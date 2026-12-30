#!/usr/bin/env python3
"""Update a paired door buzzer over USB without losing its pairing.

  tools/capture.sh buzzer                                 read-only, saves a backup
  tools/update_deployed.py check   --backup <dir>         inspects that backup
  tools/update_deployed.py write   --backup <dir> --build build_deploy
  tools/update_deployed.py restore --backup <dir>         old firmware back, pairing kept
  tools/update_deployed.py restore --backup <dir> --with-pairing
                                                          also the pairing data as it was
                                                          right before the update

Only the bootloader and the application are written. Factory data (0x172000) and
settings (0x173000) hold the pairing and are compared before and after.

Why the order of the writes matters: the debug port of the nRF54L15 locks at every
hard reset, and only running firmware opens it again. If the power fails while the
reset vector points to incomplete code, nothing can open it any more except a mass
erase. That also destroys the key that encrypts the pairing, which cannot be backed
up. So at every moment the first 16 bytes have to point to complete code:

  1. application slot   the old bootloader still starts
  2. first 16 bytes     now start the new application directly
  3. rest of bootloader
  4. first 16 bytes     now start the new bootloader

An RRAM write of 16 bytes either happens or does not, so there is no gap.
"""
import argparse, hashlib, json, os, re, socket, struct, subprocess, sys, tempfile, time

TOOLS = os.path.dirname(os.path.abspath(__file__))
SPLIT, FACTORY, SETTINGS, END = 0xD000, 0x172000, 0x173000, 0x17D000
MCUBOOT_MAGIC = bytes.fromhex("3db8f396")
APP_VECTORS = SPLIT + 0x800  # behind the MCUboot image header
LINE, PAGE = 16, 4096
# RRAMC REGION[3] and REGION[4].CONFIG. Both bootloaders protect themselves with
# them until the next reset. Low four bits: read, write, execute, secure.
WRITE_LOCKS = (0x5004B56C, 0x5004B574)
# APPROTECT, SECUREAPPROTECT, AUXAPPROTECT, ERASEPROTECT (two words each) and
# BOOTCONF. The words in between hold fixed factory patterns.
UICR_PROTECTION = (0x00, 0x1C, 0x20, 0x3C, 0x40, 0x5C, 0x60, 0x7C, 0x80)
KEEP_CALM = """
*** THE UPDATE IS NOT COMPLETE ***
Do NOT unplug USB, do NOT disconnect the battery, do NOT press RESET.
Run the same command again."""


def stop(message):
    sys.exit(f"STOP: {message}")


def one_board():
    out = subprocess.run(["ioreg", "-p", "IOUSB", "-l", "-w0"], capture_output=True, text=True).stdout
    n = out.count('"USB Product Name" = "Seeed Studio XIAO nrf54')
    if n != 1:
        stop(f"expected exactly one XIAO on USB, found {n}")


class OpenOcd:
    """One session for the whole job, so the CPU stays halted throughout."""

    def __init__(self, log):
        with socket.socket() as s:
            s.bind(("127.0.0.1", 0))
            port = s.getsockname()[1]
        self.proc = subprocess.Popen(
            [os.environ.get("OPENOCD", "openocd"), "-f", f"{TOOLS}/openocd-no-erase.cfg", "-c",
             f"bindto 127.0.0.1; gdb_port disabled; telnet_port disabled; tcl_port {port}", "-c", "init; adapter speed 4000"],
            stdout=log, stderr=log)
        for _ in range(50):
            if self.proc.poll() is not None:
                stop("no access to the chip (locked, or no contact). Nothing was changed.")
            try:
                self.sock = socket.create_connection(("127.0.0.1", port), 1)
                self.sock.settimeout(180)
                return
            except OSError:
                time.sleep(0.2)
        self.proc.terminate()
        stop("OpenOCD did not start. Nothing was changed.")

    def cmd(self, text):
        # catch: a failed command must not look like a successful one
        self.sock.sendall(f"set rc [catch {{{text}}} res]; return \"$rc $res\"\x1a".encode())
        buf = b""
        while not buf.endswith(b"\x1a"):
            chunk = self.sock.recv(65536)
            if not chunk:
                raise RuntimeError("OpenOCD ended unexpectedly")
            buf += chunk
        code, _, result = buf[:-1].decode(errors="replace").partition(" ")
        if code != "0":
            raise RuntimeError(f"{text.split()[0]}: {result.strip()}")
        return result

    def words(self, address, count):
        return [int(x, 0) for x in self.cmd(f"read_memory {address:#x} 32 {count}").split()]

    def dump(self, address, size):
        with tempfile.TemporaryDirectory() as tmp:
            self.cmd(f"dump_image {tmp}/d.bin {address:#x} {size:#x}")
            data = open(f"{tmp}/d.bin", "rb").read()
        if len(data) != size:
            raise RuntimeError(f"short read at {address:#x}")
        return data

    def load(self, address, data):
        assert address % 16 == 0 and len(data) % 16 == 0
        with tempfile.TemporaryDirectory() as tmp:
            open(f"{tmp}/l.bin", "wb").write(data)
            self.cmd("mww 0x5004b500 0x101")  # RRAMC: write enable
            self.cmd(f"load_image {tmp}/l.bin {address:#x} bin")

    def halt_opener_off(self):
        """Reset and stop before any code runs. A reset leaves the door opener's
        pin P2.02 floating, normally for milliseconds, here for the whole update.
        So drive it low, and do not go on unless the chip confirms that."""
        self.cmd("reset halt")
        self.cmd("mww 0x50050408 0x4")  # P2 OUTCLR
        self.cmd("mww 0x50050414 0x4")  # P2 DIRSET
        out, direction = self.words(0x50050400, 1)[0], self.words(0x50050410, 1)[0]
        if out & 4 or not direction & 4:
            self.cmd("reset run")
            raise RuntimeError(f"cannot hold the door opener off (OUT {out:#x}, DIR {direction:#x})")

    def close(self):
        try:
            self.sock.close()
        finally:
            self.proc.terminate()
            self.proc.wait(10)


def read_hex(path):
    """Intel HEX to {address: byte}."""
    base, mem = 0, {}
    for line in open(path):
        b = bytes.fromhex(line.strip()[1:])
        n, off, typ = b[0], int.from_bytes(b[1:3], "big"), b[3]
        if typ == 4:
            base = int.from_bytes(b[4:6], "big") << 16
        elif typ == 2:
            base = int.from_bytes(b[4:6], "big") << 4
        elif typ == 0:
            for i in range(n):
                mem[base + off + i] = b[4 + i]
    return mem


def elf_symbols(path):
    nm = subprocess.run(["find", "/opt/nordic/ncs/toolchains", "-name", "arm-zephyr-eabi-nm"],
                        capture_output=True, text=True).stdout.split()[0]
    out = subprocess.run([nm, path], capture_output=True, text=True, check=True).stdout
    return {f[2]: int(f[0], 16) for f in (line.split() for line in out.splitlines()) if len(f) == 3}


def reset_handler(flash, vectors):
    return struct.unpack_from("<I", flash, vectors + 4)[0] & ~1


def load_build(build):
    """The complete contents of 0x0 to 0x172000, unused parts erased."""
    # Sysbuild names the application after the directory of the checkout.
    name = re.search(r"^default: *(\S+)", open(os.path.join(build, "domains.yaml")).read(), re.M)
    app = os.path.join(build, name[1] if name else "matter-buzzer", "zephyr")
    boot = os.path.join(build, "mcuboot/zephyr")
    bootloader = os.path.exists(f"{boot}/zephyr.hex")
    parts = [(f"{app}/zephyr.signed.hex", SPLIT, FACTORY), (f"{boot}/zephyr.hex", 0, SPLIT)] if bootloader \
        else [(f"{app}/zephyr.hex", 0, FACTORY)]
    flash = bytearray(b"\xff" * FACTORY)
    for path, low, high in parts:
        mem = read_hex(path)
        if min(mem) != low or max(mem) >= high:
            stop(f"{path} covers {min(mem):#x} to {max(mem):#x}, expected {low:#x} to {high:#x}")
        for address, value in mem.items():
            flash[address] = value
    symbols = elf_symbols(f"{app}/zephyr.elf")
    # The code that opens the debug port has to be in the part written first.
    for name in ("z_arm_reset", "SystemInit"):
        if symbols[name] < SPLIT:
            stop(f"{name} is below {SPLIT:#x}, the safe write order does not work for this build")
    if reset_handler(flash, APP_VECTORS if bootloader else 0) != symbols["z_arm_reset"]:
        stop("hex and elf do not belong together")
    if bootloader and reset_handler(flash, 0) != elf_symbols(f"{boot}/zephyr.elf")["z_arm_reset"]:
        stop("bootloader hex and elf do not belong together")
    return bytes(flash), "CONFIG_XIAO_ANTENNA_EXTERNAL=y" in open(f"{app}/.config").read()


def plan(target):
    """The writes, in an order that never leaves the chip without a working start."""
    if target[SPLIT:SPLIT + 4] != MCUBOOT_MAGIC:
        # No bootloader: the start of the application follows, first line first.
        return [("main part", SPLIT, target[SPLIT:]), ("start of the flash", 0, target[:SPLIT])]
    return [("application", SPLIT, target[SPLIT:]),
            ("temporary start", 0, target[APP_VECTORS:APP_VECTORS + LINE]),
            ("bootloader", LINE, target[LINE:SPLIT]),
            ("final start", 0, target[:LINE])]


def write_part(ocd, start, data):
    """Write only what differs. A repeated run must not touch code that the chip
    may need to start from."""
    now = ocd.dump(start, len(data))
    offset = written = 0
    while offset < len(data):
        end = offset + PAGE - (start + offset) % PAGE
        run = offset
        while run < len(data) and now[run:end] != data[run:end]:
            run, end = min(end, len(data)), end + PAGE
        if run > offset:
            ocd.load(start + offset, data[offset:run])
            written += run - offset
            offset = run
        else:
            offset = end
    if ocd.dump(start, len(data)) != data:
        raise RuntimeError(f"read-back differs at {start:#x}")
    return written


def load_backup(path):
    flash = open(f"{path}/rram.bin", "rb").read()
    ficr = open(f"{path}/ficr.bin", "rb").read()
    if len(flash) != END:
        stop("the backup is incomplete")
    for line in open(f"{path}/SHA256SUMS"):
        digest, name = line.split()
        if hashlib.sha256(open(os.path.join(path, name), "rb").read()).hexdigest() != digest:
            stop(f"{name} in the backup is damaged")
    return flash, struct.unpack_from("<2I", ficr, 0x304)


def check(path, rehearsal=False):
    """Everything that has to be true before an update makes sense."""
    flash, device_id = load_backup(path)
    uicr = open(f"{path}/uicr.bin", "rb").read()
    log = open(f"{path}/openocd.log").read()
    # Kept only if the running device wrote to its settings between the reads.
    second = open(f"{path}/rram-check.bin", "rb").read() if os.path.exists(f"{path}/rram-check.bin") else flash
    factory, settings = flash[FACTORY:SETTINGS], flash[SETTINGS:END]
    region4 = re.findall(r"REG RRAMC_REGION4 \S+: \w+ (\w+)", log)
    results = [
        ("two reads of the firmware identical", second[:SETTINGS] == flash[:SETTINGS]),
        ("chip protection not configured (UICR)", all(uicr[a:a + 4] == b"\xff" * 4 for a in UICR_PROTECTION)),
        ("factory data present", factory[0] >> 5 == 5 and factory[:1] != b"\xff"),
        ("pairing present", b"mt/f/" in settings and b"mt/g/fidx" in settings),
        ("network credentials present", b"ot/" in settings),
        ("keys in the expected encrypted store", b"its/" in settings),
    ]
    old = flash[SPLIT:SPLIT + 4] == MCUBOOT_MAGIC
    if old:
        version = "%d.%d.%d" % struct.unpack_from("<BBH", flash, SPLIT + 20)
    if not rehearsal:
        results.append(("old firmware with bootloader found", old))
    for text, ok in results:
        print(f"  {'ok  ' if ok else 'FAIL'}  {text}")
    if old:
        print(f"  old firmware version {version}")
    print(f"  device {device_id[1]:08X}{device_id[0]:08X}, bootloader write lock {region4[-1] if region4 else 'not recorded'}")
    return all(ok for _, ok in results)


def install(path, target, rehearsal, open_ocd=OpenOcd, restore=False, pairing=None):
    """Write target to 0x0 to 0x172000, and the pairing data only if it is given."""
    flash, device_id = load_backup(path)
    if not check(path, rehearsal):
        stop("the backup does not look as expected. Nothing was changed.")
    digest = hashlib.sha256(target + (pairing or b"")).hexdigest()
    marker = f"{path}/update-started.json"
    # A restore must not replace the copy made before the update: it may be needed.
    saved = f"{path}/pairing-before-{'restore' if restore else 'update'}.bin"
    started = resuming = os.path.exists(marker)
    if resuming and json.load(open(marker))["sha256"] != digest:
        print(KEEP_CALM, file=sys.stderr)
        stop("an update with a different build was started. Finish that one first.")

    ocd = open_ocd(open(f"{path}/update.log", "a"))
    try:
        if tuple(ocd.words(0x00FFC304, 2)) != device_id:
            stop("this is a different board than the one in the backup.")
        for _ in range(2):
            ocd.halt_opener_off()
            locks = [ocd.words(a, 1)[0] for a in WRITE_LOCKS]
            if all(lock & 0xF == 0xF for lock in locks):
                break
        else:
            ocd.cmd("reset run")
            stop(f"the bootloader's write lock is still active ({', '.join(map(hex, locks))}).")

        # The pairing data may have changed since the backup, so save the newest.
        keep = ocd.dump(FACTORY, END - FACTORY)
        if resuming:
            if pairing is None and keep != open(saved, "rb").read():
                raise RuntimeError("the pairing data changed since the first attempt")
        else:
            if ocd.dump(0, FACTORY) != flash[:FACTORY] and not os.path.exists(f"{path}/update-done.json"):
                ocd.cmd("reset run")
                stop("the firmware differs from the backup, make a new one. Nothing was changed.")
            with open(saved, "wb") as f:
                f.write(keep)
            with open(marker, "w") as f:
                json.dump({"sha256": digest}, f)
        started = True

        parts = plan(target) + ([("pairing data", FACTORY, pairing)] if pairing else [])
        for text, start, data in parts:
            t = time.time()
            written = write_part(ocd, start, data)
            print(f"  {text}: {written} bytes written, {len(data)} verified, {time.time() - t:.0f} s")

        # After another reset nothing can come from a write buffer.
        ocd.halt_opener_off()
        if ocd.dump(0, FACTORY) != target:
            raise RuntimeError("final read-back differs")
        if ocd.dump(FACTORY, END - FACTORY) != (pairing or keep):
            raise RuntimeError("the pairing data is not as expected")
        print("  everything verified again after a reset, pairing data "
              + ("as before the update" if pairing else "untouched"))
        ocd.cmd("reset run")
        os.replace(marker, f"{path}/update-done.json")
        print("COMPLETE, the device is starting")
    except BaseException:
        if started:
            print(KEEP_CALM, file=sys.stderr)
        raise
    finally:
        ocd.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("mode", choices=("check", "write", "restore"))
    parser.add_argument("--backup", required=True, help="directory made by capture.sh")
    parser.add_argument("--build", help="write: the build directory, no default on purpose")
    parser.add_argument("--rehearsal", action="store_true", help="the board does not have the old bootloader")
    parser.add_argument("--with-pairing", action="store_true", help="restore: also the pairing data")
    args = parser.parse_args()
    if args.with_pairing and args.mode != "restore":
        parser.error("--with-pairing belongs to restore")
    if args.mode == "write" and not args.build:
        parser.error("write needs --build")
    os.umask(0o077)
    if args.mode == "check":
        sys.exit(0 if check(args.backup, args.rehearsal) else 1)
    one_board()
    if args.mode == "restore":
        target = load_backup(args.backup)[0][:FACTORY]
        pairing = None
        if args.with_pairing:
            pairing = open(f"{args.backup}/pairing-before-update.bin", "rb").read()
            if len(pairing) != END - FACTORY:
                stop("the saved pairing data is incomplete. Nothing was changed.")
        print("  restoring the firmware from the backup, " + (
            "and the pairing data from right before the update" if pairing else "the current pairing data stays"))
        install(args.backup, target, args.rehearsal, restore=True, pairing=pairing)
        return
    else:
        target, external = load_build(args.build)
        print(f"  antenna: {'EXTERNAL' if external else 'on-board'}")
    install(args.backup, target, args.rehearsal)


if __name__ == "__main__":
    main()
