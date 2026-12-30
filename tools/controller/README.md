# buzzerctl

Maintenance controller for the battery powered door opener (vendor 0xFFF1, product 0x8006). It joins the device as an
additional administrator next to Apple Home, over IP only, and reads its health, fetches its logs and installs firmware.
It cannot lock or unlock: there is no such command, and `pair` makes the device refuse it.

The tests run against a simulated device (`test/support/sim-device.js`). All commands have also been used with real
hardware. Looking for the device by itself (`pair` without `--address`) is not covered by the tests.

## Setup

Node.js 22.13 or newer (developed with 25). Two pinned dependencies, matter.js 0.18.2:

    cd tools/controller
    npm ci --ignore-scripts
    ./buzzerctl.js --help

The Mac must be in the same network as the Thread border router (HomePod, Apple TV) and have IPv6. If macOS asks whether
the terminal may find devices in the local network, allow it. During an update the device also connects to the Mac, so
the firewall must let `node` accept incoming connections.

## Commands

| Command | |
|---|---|
| `pair <name>` | Home: door opener > settings > *Turn On Pairing Mode*. Asks for the code without showing it, or reads it from standard input (`pbpaste \| ./buzzerctl.js pair opener`). `--address <ipv6> [--port]` contacts one address instead of looking for the device. |
| `status <name> [--json]` | Three read requests, then it disconnects. |
| `watch <name>` | Appends the status to a JSONL or CSV file every 15 minutes (`--interval`, at least 5: every read costs battery). Outages are rows with `reachable: false`. |
| `logs <name> [--type crash\|network\|enduser]` | Saves a log. The firmware may delete a crash log once it was read, so whatever arrives is kept, an incomplete log as `.partial`. |
| `update <name> <file.ota>` | Checks the image, offers it to the device, sends it, waits for the restart and confirms the version. `--check` stops after the checks. |
| `unpair <name>` | Removes this controller from the device, then the local data. `--local-only` if the device is gone. |
| `list [--json]` | Paired devices. |

`--debug` prints the matter.js log. It contains identifiers of your network; look through it before sharing it.

Exit codes: 0 done, 1 failed, 2 wrong usage, 3 device unreachable, 4 refused (wrong image, not newer, not allowed),
5 another buzzerctl is running, 6 paired but **not restricted**, 7 update not confirmed, 8 no such log, 130 interrupted.

## Updating

- The version is `softwareVersion` in the image header. It must be higher than the one on the device, so raise it for
  every build.
- An interrupted transfer starts again from zero; the protocol of the device has no resume. Run the same command again.
  After a crash of the command the device needs a while to give up the old transfer (the time limit in the SDK is 5
  minutes) and ignores new offers until then. The command keeps offering.
- Ctrl-C tells the device that the offer is withdrawn. A second Ctrl-C skips that.
- Keep the Mac awake: `caffeinate -i ./buzzerctl.js update ...`

## Access and safety

- Right after pairing, `pair` replaces this controller's own entry in the access control list of the device by
  *Administer, endpoint 0 only*, reads it back, and checks that the lock (endpoint 1) and the ring sensor (endpoint 2)
  refuse to be read. Entries of other controllers are not touched. If any of this fails it says so, offers to remove the
  pairing and exits with 6.
- **This protects against mistakes, not against somebody who has the keys.** Administer on endpoint 0 includes the access
  control list, so whoever holds the keys of this controller can give themselves access to the lock again. They can also
  install firmware. Treat the state directory like a key to the door.
- Keys and state are in `~/.config/matter-buzzer/controller/` (0700/0600). The pairing code is not stored.
- Nothing is sent to the internet. The attestation of the device is therefore checked for consistency only, not against
  the list of certified manufacturers; a development device would not be in it.
- matter.js by default reads and subscribes to everything, which would keep a sleepy device awake. Both are switched off,
  and every session is closed after the command.
- `unpair` removes only the fabric of this controller. In Home it is shown as "buzzerctl".

## Tests

    npm test

takes about ten minutes. It starts simulated devices and a second administrator in place of Home, bound to `::1`, with
mDNS limited to `lo0`. A guard (`test/support/guard.js`) blocks and records every packet to anywhere else.
