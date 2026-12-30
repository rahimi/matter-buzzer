// Everything this tool stores: fabric keys, the device list, logs. Outside the repository, private to the user.
import { execFileSync } from "node:child_process";
import {
    chmodSync,
    closeSync,
    fsyncSync,
    linkSync,
    lstatSync,
    mkdirSync,
    openSync,
    readFileSync,
    readdirSync,
    renameSync,
    rmSync,
    unlinkSync,
    writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { CliError, EXIT, UsageError } from "./errors.js";
import { scaled } from "./timing.js";

const NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/i;

export function checkName(name) {
    if (!name) throw new UsageError("A device name is required");
    if (!NAME.test(name) || /^\d{11}(\d{10})?$/.test(name)) {
        throw new UsageError("Invalid device name: use up to 32 letters, digits, - or _ (never the pairing code)");
    }
    return name;
}

function secureDirectory(path) {
    mkdirSync(path, { recursive: true, mode: 0o700 });
    const info = lstatSync(path);
    if (!info.isDirectory() || info.uid !== process.getuid()) {
        throw new CliError(`${path} is not a directory owned by you`);
    }
    if ((info.mode & 0o777) !== 0o700) chmodSync(path, 0o700);
}

export class State {
    constructor(root = process.env.BUZZERCTL_HOME ?? join(homedir(), ".config", "matter-buzzer", "controller")) {
        this.root = resolve(root);
        this.matterDir = join(this.root, "matter");
        this.logsDir = join(this.root, "logs");
        this.devicesFile = join(this.root, "devices.json");
        this.lockFile = join(this.root, "lock");
        for (const dir of [this.root, this.matterDir, this.logsDir]) secureDirectory(dir);
    }

    // --- device list -------------------------------------------------------------------------------------------------

    devices() {
        let text;
        try {
            text = readFileSync(this.devicesFile, "utf8");
        } catch (error) {
            if (error.code === "ENOENT") return {};
            throw error;
        }
        try {
            return JSON.parse(text).devices;
        } catch (cause) {
            throw new CliError(`${this.devicesFile} is damaged; restore it or remove the state directory`, EXIT.FAILED, {
                cause,
            });
        }
    }

    device(name) {
        checkName(name);
        const devices = this.devices();
        if (!Object.hasOwn(devices, name)) {
            const known = Object.keys(devices).join(", ") || "none";
            throw new CliError(`No device named "${name}" is paired (known: ${known})`, EXIT.USAGE);
        }
        return devices[name];
    }

    saveDevice(name, device) {
        this.#writeDevices({ ...this.devices(), [name]: device });
    }

    removeDevice(name) {
        const devices = this.devices();
        delete devices[name];
        this.#writeDevices(devices);
        return Object.keys(devices).length;
    }

    #writeDevices(devices) {
        writePrivateFile(this.devicesFile, `${JSON.stringify({ version: 1, devices }, undefined, 2)}\n`);
    }

    /** Deletes the fabric keys. Only valid once no device is paired any more. */
    eraseFabric() {
        rmSync(this.matterDir, { recursive: true, force: true });
        secureDirectory(this.matterDir);
    }

    // --- exclusive access --------------------------------------------------------------------------------------------

    /** Runs `action` while no other buzzerctl uses the fabric state or talks to a device. */
    async exclusive(action, { waitMs = scaled(30_000), signal } = {}) {
        const deadline = Date.now() + waitMs;
        let holder;
        while ((holder = this.#tryLock()) !== undefined) {
            if (Date.now() >= deadline) {
                throw new CliError(
                    `Another buzzerctl (pid ${holder}) is working with a device; try again later`,
                    EXIT.LOCKED,
                );
            }
            await sleep(250, undefined, { signal });
        }
        try {
            return await action();
        } finally {
            rmSync(this.lockFile, { force: true });
        }
    }

    /** @returns undefined if locked by us now, otherwise the pid of the holder */
    #tryLock() {
        const mine = `${process.pid} ${startTimeOf(process.pid)}`;
        const temporary = `${this.lockFile}.${process.pid}`;
        rmSync(temporary, { force: true });
        writePrivateFile(temporary, mine, { atomic: false });
        try {
            linkSync(temporary, this.lockFile); // atomic: fails if the lock exists
            return undefined;
        } catch (error) {
            if (error.code !== "EEXIST") throw error;
        } finally {
            unlinkSync(temporary);
        }

        let content;
        try {
            content = readFileSync(this.lockFile, "utf8");
        } catch (error) {
            if (error.code === "ENOENT") return "unknown";
            throw error;
        }
        const pid = Number(content.split(" ", 1)[0]);
        if (content === `${pid} ${startTimeOf(pid)}`) return pid;

        // The holder is gone. Move the lock away first: only one process can do that, and it checks what it moved.
        const stale = `${this.lockFile}.stale.${process.pid}`;
        try {
            renameSync(this.lockFile, stale);
        } catch (error) {
            if (error.code === "ENOENT") return "unknown";
            throw error;
        }
        const moved = readFileSync(stale, "utf8");
        if (moved !== content) {
            try {
                linkSync(stale, this.lockFile); // a new holder was faster, give the lock back
            } catch {
                // somebody else has it by now
            }
        }
        unlinkSync(stale);
        return "unknown"; // try again
    }

    /** Group and other must have no access to anything here; matter.js creates its files with the process umask. */
    enforcePermissions() {
        const visit = dir => {
            for (const entry of readdirSync(dir, { withFileTypes: true })) {
                const path = join(dir, entry.name);
                try {
                    if (entry.isDirectory()) {
                        chmodSync(path, 0o700);
                        visit(path);
                    } else if (entry.isFile()) {
                        chmodSync(path, 0o600);
                    }
                } catch (error) {
                    if (error.code !== "ENOENT") throw error;
                }
            }
        };
        visit(this.root);
    }
}

/** Start time of a process, to tell a running holder from a reused pid; empty if there is none. */
function startTimeOf(pid) {
    try {
        return execFileSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], {
            encoding: "utf8",
            stdio: ["ignore", "pipe", "ignore"],
            env: { LC_ALL: "C" },
        }).trim();
    } catch {
        return "";
    }
}

/** Writes a 0600 file, by default through a temporary file so a crash never leaves half of it. */
export function writePrivateFile(path, content, { atomic = true } = {}) {
    const target = atomic ? `${path}.tmp-${process.pid}` : path;
    const fd = openSync(target, "w", 0o600);
    try {
        const bytes = typeof content === "string" ? Buffer.from(content) : content;
        for (let offset = 0; offset < bytes.length; ) offset += writeSync(fd, bytes, offset);
        fsyncSync(fd);
    } finally {
        closeSync(fd);
    }
    chmodSync(target, 0o600);
    if (atomic) renameSync(target, path);
}
