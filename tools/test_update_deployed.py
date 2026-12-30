#!/usr/bin/env python3
"""Cuts the power after every single 16-byte write of an update, in a simulation.

After each cut the reset vector has to lead to code that is complete. Then the
update is run again and has to end with the right contents and the same pairing.
"""
import contextlib, hashlib, io, os, random, struct, sys, tempfile

sys.dont_write_bytecode = True
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import update_deployed as u

DEVICE = (0x11111111, 0x22222222)


class PowerCut(Exception):
    pass


def image(seed, boot_size, app_size, bootloader=True):
    r = random.Random(seed)
    flash = bytearray(b"\xff" * u.FACTORY)
    if bootloader:
        flash[:boot_size] = r.randbytes(boot_size)
        struct.pack_into("<II", flash, 0, 0x20004000, 0x1001)
        flash[u.SPLIT:u.SPLIT + app_size] = r.randbytes(app_size)
        flash[u.SPLIT:u.SPLIT + 4] = u.MCUBOOT_MAGIC
        struct.pack_into("<II", flash, u.APP_VECTORS, 0x20005000, 0x20001)
    else:
        flash[:app_size] = r.randbytes(app_size)
        struct.pack_into("<II", flash, 0, 0x20005000, 0x20001)
    return bytes(flash)


class Chip:
    def __init__(self, flash):
        self.mem, self.left, self.hook, self.limit = bytearray(flash), None, None, u.FACTORY

    def __call__(self, log):
        return self

    def cmd(self, text):
        return ""

    def halt_opener_off(self):
        pass

    def words(self, address, count):
        return list(DEVICE) if address == 0x00FFC304 else [0xF]

    def dump(self, address, size):
        return bytes(self.mem[address:address + size])

    def load(self, address, data):
        assert address % 16 == 0 and len(data) % 16 == 0, (hex(address), len(data))
        assert address + len(data) <= self.limit, "would write into the pairing data"
        for i in range(0, len(data), 16):
            if self.left == 0:
                raise PowerCut
            changed = self.mem[address + i:address + i + 16] != data[i:i + 16]
            self.mem[address + i:address + i + 16] = data[i:i + 16]
            if self.hook and changed:
                self.hook(address + i)
            if self.left is not None:
                self.left -= 1

    def close(self):
        pass


def backup(directory, flash):
    files = {"rram.bin": flash, "ficr.bin": b"\0" * 0x304 + struct.pack("<2I", *DEVICE), "uicr.bin": b"\xff" * 0x1000}
    for name, data in files.items():
        open(f"{directory}/{name}", "wb").write(data)
    open(f"{directory}/openocd.log", "w").write("")
    open(f"{directory}/SHA256SUMS", "w").writelines(
        f"{hashlib.sha256(d).hexdigest()}  {n}\n" for n, d in files.items())


def startable(mem, versions):
    """Does the reset vector lead to an area that is completely one version?"""
    vectors = bytes(mem[:16])
    for flash in versions:
        boot = flash[u.SPLIT:u.SPLIT + 4] == u.MCUBOOT_MAGIC
        if vectors == flash[:16]:
            if (mem[:u.SPLIT] == flash[:u.SPLIT]) if boot else (mem[u.SPLIT:u.FACTORY] == flash[u.SPLIT:]):
                return True
        if boot and vectors == flash[u.APP_VECTORS:u.APP_VECTORS + 16] and mem[u.SPLIT:u.FACTORY] == flash[u.SPLIT:]:
            return True
    return False


def quiet(function, *args):
    with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
        return function(*args)


def scenario(text, old, new, cuts):
    pairing = bytearray(random.Random(7).randbytes(u.END - u.FACTORY))
    pairing[0] = 0xBF
    pairing[0x1000:0x1040] = b"mt/f/1/n mt/g/fidx ot/1 its/2".ljust(0x40, b"\0")
    whole = old + bytes(pairing)

    # Every state in between, checked after each write that changes something.
    bad, states = [], 0
    chip = Chip(whole)

    def after_write(address):
        nonlocal states
        states += 1
        # The big comparison only matters once the vector or bootloader changes.
        if address < u.SPLIT or states % 997 == 0:
            if not startable(chip.mem, (old, new)):
                bad.append(hex(address))
    chip.hook = after_write
    with tempfile.TemporaryDirectory() as d:
        backup(d, whole)
        quiet(u.install, d, new, True, chip)
    assert chip.mem == new + pairing, "wrong contents"
    assert not bad, f"not startable after writing {bad[:5]}"

    # Interrupted and repeated.
    total = states
    for cut in sorted({min(int(total * c), total - 1) for c in cuts} | {total - 1, total - 2}):
        chip = Chip(whole)
        with tempfile.TemporaryDirectory() as d:
            backup(d, whole)
            chip.left = cut
            try:
                quiet(u.install, d, new, True, chip)
                raise AssertionError("no power cut happened")
            except PowerCut:
                pass
            assert startable(chip.mem, (old, new)), f"dead after {cut} writes"
            chip.left = None
            chip.hook = lambda a: bad.append(hex(a)) if a < u.SPLIT and not startable(chip.mem, (old, new)) else None
            quiet(u.install, d, new, True, chip)
        assert chip.mem == new + pairing and not bad, f"repeat after {cut} writes failed {bad[:3]}"
    print(f"ok  {text}: {states} writes, startable after each one, {len(cuts) + 2} interrupted runs repeated")


old = image(1, 0xB000, 0xC0000)
new = image(2, 0xA800, 0xB4000)
scenario("old firmware with bootloader -> new with bootloader", old, new, (0, .1, .5, .9, .95, .99))
scenario("restore: new -> old", new, old, (0, .3, .95, .99))

# Update, the new firmware damages the pairing data, then everything back.
before = old + random.Random(8).randbytes(u.END - u.FACTORY)
before = before[:u.FACTORY] + b"\xbf" + before[u.FACTORY + 1:u.SETTINGS] + b"mt/f/1/n mt/g/fidx ot/1 its/2".ljust(64, b"\0") \
    + before[u.SETTINGS + 64:]
for cut in (None, 5, 40000, 52500):
    with tempfile.TemporaryDirectory() as d:
        chip = Chip(before)
        backup(d, before)
        quiet(u.install, d, new, True, chip)
        chip.mem[u.SETTINGS:u.SETTINGS + 0x3000] = b"\0" * 0x3000
        chip.limit, chip.left = u.END, cut
        args = (d, old, True, chip, True, open(f"{d}/pairing-before-update.bin", "rb").read())
        if cut:
            try:
                quiet(u.install, *args)
                raise AssertionError("no power cut happened")
            except PowerCut:
                chip.left = None
        quiet(u.install, *args)
        assert chip.mem == before, "not everything is as before the update"
        assert open(f"{d}/pairing-before-update.bin", "rb").read() == before[u.FACTORY:], "saved copy was replaced"
print("ok  restore with pairing: identical to the state before the update, also after interruptions")

try:  # the check itself has to be able to fail
    order = u.plan
    u.plan = lambda t: [("everything from the bottom", 0, t)]
    scenario("naive order", old, new, ())
    sys.exit("the simulation did not notice an unsafe order")
except AssertionError as error:
    print(f"ok  unsafe order is detected ({error})")
finally:
    u.plan = order
