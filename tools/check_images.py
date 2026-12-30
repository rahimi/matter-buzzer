#!/usr/bin/env python3
#
# Copyright (c) 2026
#
# SPDX-License-Identifier: LicenseRef-Nordic-5-Clause
#
"""Check what a build really produced, then write mcuboot_and_app.hex.

Run by every build, see sysbuild.cmake. The checks:

  - MCUboot holds the public half of our signing key and no example key
  - both forms of the application are signed with our key
  - the compressed update unpacks to exactly the image that is flashed
  - nothing to be flashed overlaps the factory data or the Home pairing
  - both forms leave at least 5 % of their slot free

mcuboot_and_app.hex is for the first installation over SWD. It has no factory
data, because that would replace the identity of a device that already has one.
It consists of whole 16-byte blocks, the write unit of the RRAM: OpenOCD drops
an incomplete block without an error, and with it the end of the signature.

This works on files only and never talks to a board.
"""

import argparse
import lzma
import pickle
import sys
from pathlib import Path

HEADROOM = 0.05
IMAGE_HEADER_SIZE = 0x800  # CONFIG_ROM_START_OFFSET
WRITE_BLOCK = 16


def fail(message):
    sys.exit(f"check_images: FAILED: {message}")


def add_whole_blocks(target, source):
    """Copy source into target, filling incomplete blocks with 0xff."""
    for start, end in source.segments():
        for block in range(start - start % WRITE_BLOCK, end, WRITE_BLOCK):
            for address in range(block, block + WRITE_BLOCK):
                target[address] = source[address]  # 0xff where source has nothing


def main():
    parser = argparse.ArgumentParser(description=__doc__,
                                     formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--key", type=Path, required=True)
    parser.add_argument("--zephyr-base", type=Path, required=True)
    parser.add_argument("--mcuboot-source", type=Path, required=True)
    parser.add_argument("--build-dir", type=Path, required=True)
    parser.add_argument("--app", required=True, help="name of the application image")
    args = parser.parse_args()

    sys.path.insert(0, str(args.zephyr_base / "scripts/dts/python-devicetree/src"))
    sys.path.insert(0, str(args.mcuboot_source / "scripts"))
    from imgtool import keys
    from imgtool.image import Image, VerifyResult
    from intelhex import IntelHex

    merged_path = args.build_dir / "mcuboot_and_app.hex"
    merged_path.unlink(missing_ok=True)

    app_dir = args.build_dir / args.app / "zephyr"
    mcuboot_dir = args.build_dir / "mcuboot/zephyr"

    # The two images have to agree on the memory map.
    maps = []
    for directory in (app_dir, mcuboot_dir):
        with open(directory / "edt.pickle", "rb") as f:
            nodes = pickle.load(f).label2node
        maps.append({label: (nodes[label].regs[0].addr, nodes[label].regs[0].size)
                     for label in ("boot_partition", "slot0_partition", "slot1_partition",
                                   "factory_data_partition", "storage_partition",
                                   "cpuapp_sram", "diagnostics_ram")})
    if maps[0] != maps[1]:
        fail(f"MCUboot and the application use different memory maps: {maps}")
    boot, slot0, slot1 = (maps[0][f"{name}_partition"] for name in ("boot", "slot0", "slot1"))

    # Keys. MCUboot stores the public key in the form get_public_bytes() returns.
    key = keys.load(str(args.key))
    mcuboot = (mcuboot_dir / "zephyr.bin").read_bytes()
    if key.get_public_bytes() not in mcuboot:
        fail(f"MCUboot does not contain the public key of {args.key}")
    for example in args.mcuboot_source.glob("*.pem"):
        try:
            public = keys.load(str(example)).get_public_bytes()
        except Exception:  # an encryption key, or one that needs a password
            continue
        if public in mcuboot:
            fail(f"MCUboot contains the example key {example.name}")

    raw_hex = app_dir / "zephyr.signed.hex"
    update = app_dir / "zephyr.signed.bin"
    for image in (raw_hex, update):
        result, version, _, _ = Image.verify(str(image), key)
        if result != VerifyResult.OK:
            fail(f"{image} is not signed with {args.key}: {result}")

    # The update: header, two bytes of LZMA2 parameters, compressed image.
    raw = IntelHex(str(raw_hex))
    raw_image = raw.tobinstr()
    raw_size = int.from_bytes(raw_image[12:16], "little")
    packed = update.read_bytes()
    packed_size = int.from_bytes(packed[12:16], "little")
    unpacked = lzma.LZMADecompressor(format=lzma.FORMAT_RAW, filters=[
        {"id": lzma.FILTER_ARMTHUMB},
        {"id": lzma.FILTER_LZMA2, "dict_size": 128 * 1024},
    ]).decompress(packed[IMAGE_HEADER_SIZE + 2:IMAGE_HEADER_SIZE + packed_size])
    if unpacked != raw_image[IMAGE_HEADER_SIZE:IMAGE_HEADER_SIZE + raw_size]:
        fail("the compressed update does not unpack to the signed application")

    # Addresses.
    boot_hex = IntelHex(str(mcuboot_dir / "zephyr.hex"))
    if boot_hex.minaddr() < boot[0] or boot_hex.maxaddr() >= sum(boot):
        fail("MCUboot does not fit its partition")
    if raw.minaddr() != slot0[0]:
        fail(f"the application starts at {raw.minaddr():#x}, not at {slot0[0]:#x}")
    merged = IntelHex()
    add_whole_blocks(merged, boot_hex)
    add_whole_blocks(merged, raw)
    if merged.maxaddr() >= sum(slot0):
        fail(f"the merged file reaches {merged.maxaddr():#x}, beyond the first slot")

    # Sizes.
    print("check_images: version {}.{}.{}+{}, keys, signatures and addresses are good".format(*version))
    too_big = False
    for name, size, slot in (("MCUboot", len(mcuboot), boot),
                             ("application", raw.maxaddr() + 1 - slot0[0], slot0),
                             ("compressed update", len(packed), slot1)):
        free = 1 - size / slot[1]
        print(f"check_images: {name:<17} {size:>7} of {slot[1]:>7} bytes, {free:6.1%} free")
        too_big |= free < HEADROOM and slot is not boot
    if too_big:
        fail(f"less than {HEADROOM:.0%} of a slot is free")

    merged.write_hex_file(str(merged_path))
    print("check_images: wrote", merged_path, ", ".join(
        f"{start:#x}-{end:#x}" for start, end in merged.segments()))


if __name__ == "__main__":
    main()
