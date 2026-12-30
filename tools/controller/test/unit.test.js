import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import "./support/guard.js";
import { decodePairingCode } from "../lib/pair.js";
import { State, checkName } from "../lib/state.js";
import { formatStatus } from "../lib/status.js";

const directory = mkdtempSync(join(tmpdir(), "buzzerctl-unit-"));
after(() => rmSync(directory, { recursive: true, force: true }));

test("a manual code names the short discriminator, so that no other device is tried", async () => {
    const types = await import("@matter/main/types");
    const matter = { types };
    // Codes of the simulated device: passcode 20202021, discriminator 3840
    assert.deepEqual(decodePairingCode(matter, "3497-011-2332"), { passcode: 20202021, shortDiscriminator: 15 });
    const qr = types.QrPairingCodeCodec.encode([
        { version: 0, vendorId: 0xfff1, productId: 0x8006, flowType: 0, discriminator: 3840, passcode: 20202021, discoveryCapabilities: 4 },
    ]); // prettier-ignore
    assert.deepEqual(decodePairingCode(matter, qr), { passcode: 20202021, longDiscriminator: 3840 });
    for (const bad of ["", "123", "34970112333", "MT:XYZ"]) {
        assert.throws(() => decodePairingCode(matter, bad), error => error.exitCode === 2 && !(bad && error.message.includes(bad)));
    } // prettier-ignore
});

test("names", () => {
    for (const bad of ["", "../x", "a b", ".", "34970112332", "__proto__ "]) assert.throws(() => checkName(bad));
    assert.equal(checkName("front-door"), "front-door");
});

test("the lock keeps a second user out and survives a crashed one", async () => {
    const state = new State(join(directory, "state"));
    await state.exclusive(async () => {
        await assert.rejects(new State(state.root).exclusive(() => {}, { waitMs: 300 }), { exitCode: 5 });
    });
    assert.ok(!existsSync(state.lockFile));

    writeFileSync(state.lockFile, "999999 Thu Jan  1 00:00:00 1970"); // left by a process that is gone
    assert.equal(await state.exclusive(() => "done", { waitMs: 2000 }), "done");
    writeFileSync(state.lockFile, `${process.ppid} Thu Jan  1 00:00:00 1970`); // its pid belongs to another process now
    assert.equal(await state.exclusive(() => "done", { waitMs: 2000 }), "done");
});

test("directories and files are private whatever the umask", () => {
    const umask = process.umask(0);
    try {
        const state = new State(join(directory, "open"));
        state.saveDevice("a", { nodeId: "1" });
        for (const path of [state.root, state.matterDir, state.logsDir]) assert.equal(statSync(path).mode & 0o777, 0o700);
        assert.equal(statSync(state.devicesFile).mode & 0o777, 0o600);
    } finally {
        process.umask(umask);
    }
});

test("a device that reports nothing is still shown", () => {
    const keys = ["softwareVersion", "softwareVersionString", "uptimeSeconds", "rebootCount", "bootReason"];
    const empty = new Proxy({ faults: [], unsupported: keys }, { get: (target, key) => target[key] ?? null });
    assert.match(formatStatus("x", empty), /Software +not reported/);
});
