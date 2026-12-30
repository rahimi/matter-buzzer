// Runs every command of buzzerctl as a separate process against simulated devices on the loopback interface.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import "./support/guard.js";
import { Sandbox } from "./support/harness.js";
import { startHome } from "./support/home.js";
import { makeImage } from "./support/make-image.js";

const PORT = 5590;
const directory = mkdtempSync(join(tmpdir(), "buzzerctl-test-"));
process.env.GUARD_LOG = join(directory, "guard.log");
const sandbox = new Sandbox(directory);
const image = (name, options) => makeImage(join(directory, name), options);

let home, homeDevice, sim, pairing;

function filesBelow(dir) {
    return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
        const path = join(dir, entry.name);
        return entry.isDirectory() ? [path, ...filesBelow(path)] : [path];
    });
}

function expectExit(result, code) {
    assert.equal(result.code, code, `exit code\n--- stdout\n${result.stdout}\n--- stderr\n${result.stderr}`);
    return result;
}

const pairArgs = (name, port = PORT) => ["pair", name, "--address", "::1", "--port", String(port)];

before(async () => {
    // A sleepy device that polls every second, every 200 ms while something is going on, and loses 3 % of the packets
    sim = await sandbox.device("opener", PORT, "--slow-poll", "1000", "--fast-poll", "200", "--loss", "0.03");
    home = await startHome(join(directory, "home"));
    homeDevice = await home.pair({ port: PORT, passcode: 20202021 });
});

after(async () => {
    await home?.close();
    await sandbox.close();
    if (process.env.KEEP_TEST_FILES) console.log(`Kept ${directory}`);
    else rmSync(directory, { recursive: true, force: true });
    setTimeout(() => process.exit(), 500).unref(); // timers of matter.js
});

describe("pair", () => {
    test("refuses a pairing code on the command line and an invalid one on standard input", async () => {
        const argument = expectExit(await sandbox.run(["pair", "opener", "34970112332"]), 2);
        assert.doesNotMatch(argument.stdout + argument.stderr, /34970112332/);
        const swapped = expectExit(await sandbox.run(["pair", "34970112332"]), 2);
        assert.doesNotMatch(swapped.stdout + swapped.stderr, /34970112332/);
        const invalid = expectExit(await sandbox.run(pairArgs("opener"), { input: "34970112333\n" }), 2);
        assert.doesNotMatch(invalid.stdout + invalid.stderr, /34970112333/);
    });

    test("joins with the code from Home, limits itself to endpoint 0 and leaves the rest alone", async () => {
        pairing = await homeDevice.pairingCode();
        const before = await sim.call("state");
        await sim.call("resetStats");

        const result = expectExit(await sandbox.run(pairArgs("opener"), { input: `${pairing.code}\n` }), 0);
        assert.match(result.stdout, /Administer on endpoint 0 only/);
        assert.match(result.stdout, /Access entries of other controllers: 1, unchanged/);

        const state = await sim.call("state");
        assert.deepEqual(state.fabrics.map(f => f.label).sort(), ["Home", "buzzerctl"]);
        const homeIndex = state.fabrics.find(f => f.label === "Home").index;
        assert.deepEqual(
            state.acl.filter(e => e.fabricIndex === homeIndex),
            before.acl,
            "Home's entry is untouched",
        );
        const own = state.acl.filter(e => e.fabricIndex !== homeIndex);
        assert.equal(own.length, 1);
        assert.equal(own[0].privilege, 5);
        assert.deepEqual(own[0].targets, [{ cluster: null, endpoint: 0, deviceType: null }]);
        assert.equal(state.location, "US", "keeps the country Home configured");
        assert.equal(state.regulatoryConfig, 2, "keeps the location type Home configured");

        const stats = await sim.call("stats");
        assert.equal(stats.subscribes, 0, "no subscription");
        assert.equal(state.subscriptions, 0);
    });

    test("does not show or store the pairing code", async () => {
        const compact = pairing.code.replaceAll("-", "");
        for (const path of filesBelow(sandbox.home)) {
            if (statSync(path).isDirectory()) continue;
            const content = readFileSync(path, "latin1");
            for (const secret of [compact, String(pairing.passcode), pairing.qr]) {
                assert.ok(!content.includes(secret), `${path} contains the code`);
            }
        }
    });

    test("lock and unlock commands with its identity are rejected, Home can still lock", async () => {
        await sim.call("resetStats");
        const result = expectExit(
            await sandbox.run(["opener"], { script: join(import.meta.dirname, "support", "try-lock.js") }),
            0,
        );
        assert.deepEqual(JSON.parse(result.stdout), {
            lockDoor: "UnsupportedAccess",
            unlockDoor: "UnsupportedAccess",
        });
        const { lockCommands, unlockCommands } = await sim.call("stats");
        assert.deepEqual({ lockCommands, unlockCommands }, { lockCommands: 0, unlockCommands: 0 });
        await homeDevice.lock();
        assert.equal((await sim.call("stats")).lockCommands, 1);
    });

    test("a second pairing under the same name is refused, list shows the first", async () => {
        expectExit(await sandbox.run(pairArgs("opener"), { input: "34970112332" }), 2);
        const list = JSON.parse(expectExit(await sandbox.run(["list", "--json"]), 0).stdout);
        assert.equal(list.length, 1);
        assert.equal(list[0].name, "opener");
        assert.equal(list[0].restricted, true);
        assert.match(expectExit(await sandbox.run(["list"]), 0).stdout, /opener .*endpoint 0 only/);
    });
});

describe("status", () => {
    test("shows one screen", async () => {
        const { stdout } = expectExit(await sandbox.run(["status", "opener"]), 0);
        assert.match(stdout, /Software +1\.0\.0 \(1\)/);
        assert.match(stdout, /SleepyEndDevice, parent RSSI -71 dBm average \/ -69 dBm last, LQI 3/);
        assert.match(stdout, /Battery +3\.912 V, 81\.5 %/);
    });

    test("--json is complete, marks what the device lacks, and reads endpoint 0 only", async () => {
        await sim.call("resetStats");
        const status = JSON.parse(expectExit(await sandbox.run(["status", "opener", "--json"]), 0).stdout);
        assert.equal(status.softwareVersion, 1);
        assert.equal(status.batteryPercent, 81.5);
        assert.equal(status.detachedCount, 2);
        assert.equal(status.parentChangeCount, 1);
        assert.equal(status.txRetries, 87);
        assert.equal(status.bootReason, "PowerOnReboot");
        assert.deepEqual(status.faults, []);
        assert.equal(status.txIndirectRetriesExpired, null);
        assert.ok(status.unsupported.includes("txIndirectRetriesExpired"));

        const { reads, subscribes, writes, invokes } = await sim.call("stats");
        assert.deepEqual({ subscribes, writes, invokes }, { subscribes: 0, writes: 0, invokes: [] });
        assert.equal(reads.length, 3, "three read requests");
        for (const { paths } of reads) {
            assert.ok(paths.length <= 9);
            for (const path of paths) assert.match(path, /^0\/\d+\/\d+$/, "a concrete path on endpoint 0");
        }
    });

    test("an unreachable device and an unknown name have their own exit codes", async () => {
        await sim.call("radio", { offline: true });
        try {
            assert.match(expectExit(await sandbox.run(["status", "opener"]), 3).stderr, /did not answer|cannot be reached/);
        } finally {
            await sim.call("radio", { offline: false });
        }
        expectExit(await sandbox.run(["status", "other"]), 2);
    });
});

describe("watch", () => {
    test("keeps the interval above five minutes", async () => {
        assert.match(expectExit(await sandbox.run(["watch", "opener", "--interval", "1"]), 2).stderr, /at least 5/);
    });

    test("records the status, an outage and the recovery", async () => {
        const file = join(directory, "watch.jsonl");
        const args = ["watch", "opener", "--interval", "0.02", "--allow-short-interval", "--output", file];
        const watch = sandbox.start(args);
        await watch.saw(/ up \d+ s/);
        await sim.call("radio", { offline: true });
        await watch.saw(/UNREACHABLE/);
        await sim.call("radio", { offline: false });
        const rows = () =>
            readFileSync(file, "utf8")
                .trim()
                .split("\n")
                .map(line => JSON.parse(line));
        while (!rows().at(-1).reachable) await new Promise(resolve => setTimeout(resolve, 200));
        watch.kill("SIGINT");
        expectExit(await watch.done, 0);

        assert.equal(rows()[0].reachable, true);
        assert.equal(rows()[0].batteryMillivolts, 3912);
        assert.ok(rows().some(row => row.reachable === false && row.error));
        assert.equal(rows().at(-1).reachable, true);
        for (const { time } of rows()) assert.ok(!Number.isNaN(Date.parse(time)));
        assert.equal((await sim.call("state")).subscriptions, 0);
    });

    test("writes CSV and appends to it", async () => {
        const file = join(directory, "watch.csv");
        const args = ["watch", "opener", "--interval", "0", "--allow-short-interval", "--count", "1", "--output", file];
        expectExit(await sandbox.run(args), 0);
        expectExit(await sandbox.run(args), 0);
        const lines = readFileSync(file, "utf8").trim().split("\n");
        assert.equal(lines.length, 3, "one heading, two rows");
        assert.equal(lines[1].split(",").length, lines[0].split(",").length);
        assert.equal(lines[1].split(",")[lines[0].split(",").indexOf("batteryMillivolts")], "3912");
    });
});

describe("logs", () => {
    test("saves a short log from the response", async () => {
        const file = join(directory, "crash.log");
        const { stdout } = expectExit(await sandbox.run(["logs", "opener", "--output", file]), 0);
        assert.match(stdout, /inline/);
        assert.match(readFileSync(file, "utf8"), /simulated fault: reason 3/);
    });

    test("receives a long log by BDX", async () => {
        const result = expectExit(await sandbox.run(["logs", "opener", "--type", "network"]), 0);
        assert.match(result.stdout, /Saved 36000 bytes \(BDX\)/);
        const [name] = readdirSync(join(sandbox.home, "logs")).filter(name => name.startsWith("opener-network"));
        const text = readFileSync(join(sandbox.home, "logs", name), "utf8");
        assert.ok(text.startsWith("[000000]") && text.includes("[001499]"));
    });

    test("accepts a cut off log from a device without BDX", async () => {
        await sim.call("logOptions", { bdx: false });
        const file = join(directory, "short.log");
        const result = expectExit(await sandbox.run(["logs", "opener", "--type", "network", "--output", file]), 0);
        assert.match(result.stderr, /may have cut it off/);
        assert.equal(statSync(file).size, 1024);
        await sim.call("logOptions", { bdx: true });
    });

    test("keeps what arrived when the transfer breaks off", async () => {
        await sim.call("logOptions", { abortAfter: 10_000 });
        const file = join(directory, "broken.log");
        const { stderr } = expectExit(
            await sandbox.run(["logs", "opener", "--type", "network", "--output", file]),
            3,
        );
        assert.match(stderr, /broke off/);
        const { size } = statSync(`${file}.partial`);
        assert.ok(size > 0 && size < 36_000);
        assert.ok(!existsSync(file));
        await sim.call("logOptions", { abortAfter: 0 });
        await sim.call("radio", { offline: false });
    });

    test("reports a missing log and a busy device", async () => {
        expectExit(await sandbox.run(["logs", "opener", "--type", "enduser"]), 8);
        await sim.call("logOptions", { busy: 1 });
        assert.match(expectExit(await sandbox.run(["logs", "opener"]), 1).stderr, /busy/);
    });
});

describe("update", () => {
    test("refuses unsuitable images without touching the device", async () => {
        await sim.call("resetStats");
        const cases = [
            [await image("vendor.ota", { vendorId: 0xfff2, version: 9 }), /vendor 0xFFF2/],
            [await image("product.ota", { productId: 0x8007, version: 9 }), /product 0x8007/],
        ];
        const damaged = await image("damaged.ota", { version: 9 });
        const bytes = readFileSync(damaged);
        bytes[bytes.length - 10] ^= 0xff;
        writeFileSync(damaged, bytes);
        cases.push([damaged, /not an intact Matter OTA image/]);
        const truncated = await image("truncated.ota", { version: 9 });
        writeFileSync(truncated, readFileSync(truncated).subarray(0, 30_000));
        cases.push([truncated, /not an intact Matter OTA image/]);
        const garbage = join(directory, "garbage.ota");
        writeFileSync(garbage, "not an image");
        cases.push([garbage, /not an intact Matter OTA image/]);
        for (const [file, message] of cases) {
            assert.match(expectExit(await sandbox.run(["update", "opener", file]), 4).stderr, message);
        }
        const { reads } = await sim.call("stats");
        assert.equal(reads.length, 0, "decided without asking the device");
    });

    test("refuses a version that is not newer or not applicable", async () => {
        const same = await image("same.ota", { version: 1 });
        assert.match(expectExit(await sandbox.run(["update", "opener", same]), 4).stderr, /already runs version 1/);
        const older = await image("older.ota", { version: 0 });
        assert.match(expectExit(await sandbox.run(["update", "opener", older]), 4).stderr, /older than version 1/);
        const later = await image("later.ota", { version: 9, minApplicableSoftwareVersion: 5 });
        assert.match(expectExit(await sandbox.run(["update", "opener", later]), 4).stderr, /applies to versions 5/);
        assert.equal((await sim.call("state")).defaultOtaProviders, 0);
    });

    test("--check changes nothing", async () => {
        await sim.call("resetStats");
        const file = await image("v2.ota", { version: 2, size: 80_000 });
        assert.match(expectExit(await sandbox.run(["update", "opener", file, "--check"]), 0).stdout, /Nothing was changed/);
        const { writes, invokes } = await sim.call("stats");
        assert.deepEqual({ writes, invokes }, { writes: 0, invokes: [] });
    });

    test("killed in the middle, started again, completes", async () => {
        const file = join(directory, "v2.ota");
        const first = sandbox.start(["update", "opener", file]);
        await first.saw(/Sending [2-5]\d %/);
        first.kill("SIGKILL");
        assert.equal((await first.done).code, "SIGKILL");
        assert.equal((await sim.call("state")).version, 1);

        const second = expectExit(await sandbox.run(["update", "opener", file]), 0);
        assert.match(second.stdout, /Update complete: "opener" runs version 2/);
        const state = await sim.call("state");
        assert.equal(state.version, 2);
        assert.equal(state.defaultOtaProviders, 0, "no provider entry left behind");
        assert.equal(state.subscriptions, 0);
    });

    test("survives an outage of the device during the transfer; other commands wait and give up", async () => {
        const file = await image("v3.ota", { version: 3, size: 80_000 });
        const update = sandbox.start(["update", "opener", file]);
        await update.saw(/Sending [2-5]\d %/);
        assert.match(expectExit(await sandbox.run(["status", "opener"]), 5).stderr, /Another buzzerctl/);
        await sim.call("reboot", { offlineMs: 3000 }); // battery contact lost: the download is gone
        const result = expectExit(await update.done, 0);
        assert.match(result.stdout, /runs version 3/);
        assert.equal((await sim.call("state")).version, 3);
    });

    test("Ctrl-C withdraws the offer", async () => {
        const file = await image("v4.ota", { version: 4, size: 80_000 });
        const { version } = await sim.call("state");
        const update = sandbox.start(["update", "opener", file]);
        await update.saw(/Sending [2-5]\d %/);
        update.kill("SIGINT");
        expectExit(await update.done, 130);
        const state = await sim.call("state");
        assert.equal(state.version, version);
        assert.equal(state.defaultOtaProviders, 0);
    });

    test("reports an image that the bootloader does not accept", async () => {
        const { version } = await sim.call("state");
        await sim.call("simOptions", { rejectImage: true });
        const result = expectExit(await sandbox.run(["update", "opener", join(directory, "v4.ota")]), 7);
        assert.match(result.stderr, /refused or reverted/);
        assert.equal((await sim.call("state")).version, version);
    });
});

describe("devices that behave differently", () => {
    test("another product is not paired and keeps no trace", async () => {
        const other = await sandbox.device("other-product", PORT + 1, "--product-id", "0x8007");
        const result = expectExit(await sandbox.run(pairArgs("wrong", PORT + 1), { input: "34970112332" }), 1);
        assert.match(result.stderr, /not the door opener; not paired/);
        assert.deepEqual((await other.call("state")).fabrics, []);
        assert.equal(JSON.parse((await sandbox.run(["list", "--json"])).stdout).length, 1);
        await other.stop();
    });

    test("a device that ignores the restriction is reported, and the pairing can be undone at once", async () => {
        const stubborn = await sandbox.device("stubborn", PORT + 2, "--ignore-acl-write");
        const kept = expectExit(await sandbox.run(pairArgs("stubborn", PORT + 2), { input: "34970112332" }), 6);
        assert.match(kept.stderr, /NOT restricted/);
        assert.match(kept.stderr, /lock endpoint answered a read with a value/);
        assert.match((await sandbox.run(["list"])).stdout, /stubborn .*NOT RESTRICTED/);

        // Without the restriction the same lock command works, so the rejection above really comes from the restriction
        const script = join(import.meta.dirname, "support", "try-lock.js");
        assert.equal(JSON.parse((await sandbox.run(["stubborn"], { script })).stdout).lockDoor, "Success");

        expectExit(await sandbox.run(["unpair", "stubborn"]), 0);
        assert.deepEqual((await stubborn.call("state")).fabrics, []);
        await stubborn.stop();

        const again = await sandbox.device("stubborn-2", PORT + 3, "--ignore-acl-write");
        const args = [...pairArgs("stubborn", PORT + 3), "--remove-if-unrestricted"];
        assert.match(expectExit(await sandbox.run(args, { input: "34970112332" }), 6).stderr, /removed again/);
        assert.deepEqual((await again.call("state")).fabrics, []);
        assert.equal(JSON.parse((await sandbox.run(["list", "--json"])).stdout).length, 1);
        await again.stop();
    });
});

describe("local files", () => {
    test("are private", () => {
        for (const path of [sandbox.home, ...filesBelow(sandbox.home)]) {
            const { mode } = statSync(path);
            const expected = statSync(path).isDirectory() ? 0o700 : 0o600;
            assert.equal((mode & 0o777).toString(8), expected.toString(8), path);
        }
        assert.deepEqual(readdirSync(join(directory, "user-home")), [], "nothing outside the state directory");
    });
});

describe("unpair", () => {
    test("keeps the pairing if the device cannot be reached", async () => {
        await sim.call("radio", { offline: true });
        expectExit(await sandbox.run(["unpair", "opener"]), 3);
        await sim.call("radio", { offline: false });
        assert.equal(JSON.parse((await sandbox.run(["list", "--json"])).stdout).length, 1);
    });

    test("removes only its own fabric, then the keys", async () => {
        const before = await sim.call("state");
        expectExit(await sandbox.run(["unpair", "opener"]), 0);
        const state = await sim.call("state");
        assert.deepEqual(state.fabrics.map(f => f.label), ["Home"]);
        const homeIndex = state.fabrics[0].index;
        assert.deepEqual(state.acl, before.acl.filter(e => e.fabricIndex === homeIndex));
        await homeDevice.reconnect();
        await homeDevice.lock(); // Home still works
        assert.deepEqual(readdirSync(join(sandbox.home, "matter")), []);
        assert.match((await sandbox.run(["list"])).stdout, /No devices/);
    });

    test("--local-only forgets a device that is gone", async () => {
        const { code } = await homeDevice.pairingCode();
        expectExit(await sandbox.run(pairArgs("opener"), { input: code }), 0);
        await sim.call("radio", { offline: true });
        assert.match(expectExit(await sandbox.run(["unpair", "opener", "--local-only"]), 0).stderr, /still trusts/);
        assert.deepEqual(readdirSync(join(sandbox.home, "matter")), []);
    });
});

test("nothing tried to leave this Mac", () => {
    assert.equal(existsSync(sandbox.guardLog) ? readFileSync(sandbox.guardLog, "utf8") : "", "");
});
