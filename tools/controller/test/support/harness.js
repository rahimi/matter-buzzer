import { fork, spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const support = dirname(fileURLToPath(import.meta.url));
const root = join(support, "..", "..");

/** Starts simulated devices and the command line tool inside the loopback sandbox. */
export class Sandbox {
    #children = new Set();

    constructor(directory) {
        this.directory = directory;
        this.guardLog = join(directory, "guard.log");
        this.home = join(directory, "buzzerctl");
        this.env = {
            PATH: process.env.PATH,
            HOME: join(directory, "user-home"), // a forgotten path must not end up in the real one
            NODE_OPTIONS: `--import ${join(support, "guard.js")}`,
            GUARD_LOG: this.guardLog,
            BUZZERCTL_HOME: this.home,
            BUZZERCTL_LOOPBACK_ONLY: "1",
            BUZZERCTL_TEST_SPEEDUP: "5",
        };
        mkdirSync(this.env.HOME, { recursive: true });
    }

    async device(name, port, ...args) {
        const device = new Device(
            () =>
                this.#track(
                    fork(
                        join(support, "sim-device.js"),
                        ["--storage", join(this.directory, name), "--port", String(port), ...args],
                        { env: this.env, stdio: ["ignore", "inherit", "inherit", "ipc"] },
                    ),
                ),
        );
        await device.ready();
        return device;
    }

    /** Starts buzzerctl. `done` resolves to {code, stdout, stderr}; `saw(text)` once that text was printed. */
    start(args, { input = "", script = join(root, "buzzerctl.js"), env = {} } = {}) {
        const child = spawn(process.execPath, [script, ...args], {
            env: { ...this.env, ...env },
            stdio: ["pipe", "pipe", "pipe"],
        });
        this.#track(child);
        child.stdin.on("error", () => {});
        child.stdin.end(input);
        const output = { stdout: "", stderr: "" };
        const listeners = new Set();
        for (const stream of ["stdout", "stderr"]) {
            child[stream].setEncoding("utf8").on("data", text => {
                output[stream] += text;
                for (const listener of listeners) listener();
            });
        }
        const done = new Promise(resolve => {
            child.on("close", (code, signal) => resolve({ code: code ?? signal, ...output }));
        });
        return {
            done,
            kill: signal => child.kill(signal),
            saw: pattern =>
                new Promise((resolve, reject) => {
                    const check = () => {
                        if (pattern.test(output.stdout + output.stderr)) {
                            listeners.delete(check);
                            resolve();
                        }
                    };
                    listeners.add(check);
                    done.then(result => reject(new Error(`exited before ${pattern}: ${JSON.stringify(result)}`)));
                    check();
                }),
        };
    }

    run(args, options) {
        return this.start(args, options).done;
    }

    #track(child) {
        this.#children.add(child);
        child.on("exit", () => this.#children.delete(child));
        return child;
    }

    /** Ends what is still running, only processes started here. */
    async close() {
        await Promise.all(
            [...this.#children].map(child => {
                const exited = new Promise(resolve => child.once("exit", resolve));
                child.kill("SIGKILL");
                return exited;
            }),
        );
    }
}

const REBOOT_EXIT_CODE = 75;

/** A simulated device: a process that is started again whenever it "reboots". */
class Device {
    #start;
    #child;
    #ready;
    #nextId = 1;
    #pending = new Map();

    constructor(start) {
        this.#start = start;
        this.#boot();
    }

    #boot() {
        const child = (this.#child = this.#start());
        let offlineMs = 0;
        this.#ready = new Promise((resolve, reject) => {
            child.on("message", message => {
                if (message.event === "ready") resolve();
                else if (message.event === "reboot") {
                    ({ offlineMs } = message);
                    this.#ready = new Promise(resolve => child.once("exit", resolve))
                        .then(() => new Promise(resolve => setTimeout(resolve, offlineMs)))
                        .then(() => this.#boot());
                } else {
                    const { resolve, reject } = this.#pending.get(message.id);
                    this.#pending.delete(message.id);
                    if (message.error) reject(new Error(message.error));
                    else resolve(message.result);
                }
            });
            child.once("exit", code => {
                if (code !== REBOOT_EXIT_CODE) reject(new Error(`The simulator exited with ${code}`));
            });
        });
        this.#ready.catch(() => {}); // reported by ready() if anybody still cares
        return this.#ready;
    }

    /** Resolves when the device runs, also if it is just rebooting. */
    ready() {
        return this.#ready;
    }

    async call(cmd, arg) {
        await this.ready();
        return new Promise((resolve, reject) => {
            const id = this.#nextId++;
            this.#pending.set(id, { resolve, reject });
            this.#child.send({ id, cmd, arg });
        });
    }

    async stop() {
        await this.ready();
        const exited = new Promise(resolve => this.#child.once("exit", resolve));
        this.#child.kill();
        await exited;
    }
}
