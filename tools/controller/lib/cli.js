import { parseArgs } from "node:util";
import { CliError, EXIT, UsageError, explain } from "./errors.js";
import { State } from "./state.js";

const USAGE = `buzzerctl - maintenance for the Matter door opener (never locks or unlocks)

  buzzerctl pair <name>                       join as an additional administrator; the pairing code from Home
                                              ("Turn On Pairing Mode") is asked for or read from standard input
      --address <ipv6> [--port 5540]          contact this address only instead of looking for the device
      --accept-attestation                    pair although the device attestation has unexpected findings
      --remove-if-unrestricted                undo the pairing without asking if access cannot be restricted
  buzzerctl status <name> [--json]            read the health of the device once
  buzzerctl watch <name>                      record the status regularly until interrupted
      --interval <min>                        minutes between reads, default 15, at least 5
      --format jsonl|csv  --output <file>  --count <n>
  buzzerctl logs <name>                       fetch a log from the device
      --type crash|network|enduser            default crash
      --output <file>  --inline               do without a BDX transfer (the device may cut the log off)
  buzzerctl update <name> <file.ota>          install a firmware image on the device
      --timeout <min>                         give up after this time, default 60
      --check                                 only check the file and the device, change nothing
  buzzerctl unpair <name> [--local-only]      remove this controller from the device, then the local data
  buzzerctl list [--json]                     paired devices

  --debug prints the matter.js log to standard error.
`;

const COMMANDS = {
    pair: {
        address: { type: "string" },
        port: { type: "string", default: "5540" },
        "accept-attestation": { type: "boolean" },
        "remove-if-unrestricted": { type: "boolean" },
    },
    status: { json: { type: "boolean" } },
    watch: {
        interval: { type: "string", default: "15" },
        "allow-short-interval": { type: "boolean" }, // for the tests
        format: { type: "string" },
        output: { type: "string" },
        count: { type: "string" },
    },
    logs: {
        type: { type: "string", default: "crash" },
        output: { type: "string" },
        inline: { type: "boolean" },
    },
    update: {
        timeout: { type: "string", default: "60" },
        check: { type: "boolean" },
    },
    unpair: { "local-only": { type: "boolean" } },
    list: { json: { type: "boolean" } },
};

export async function main(argv) {
    const interrupt = new AbortController();
    const onSignal = () => {
        if (interrupt.signal.aborted) process.exit(EXIT.INTERRUPTED); // second Ctrl-C
        interrupt.abort(new CliError("Interrupted", EXIT.INTERRUPTED));
    };
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);

    let exitCode;
    try {
        exitCode = (await run(argv, interrupt.signal)) ?? EXIT.OK;
    } catch (error) {
        const reason = interrupt.signal.aborted ? interrupt.signal.reason : error;
        if (reason instanceof CliError) {
            console.error(`buzzerctl: ${reason.message}`);
            exitCode = reason.exitCode;
        } else {
            console.error(`buzzerctl: ${explain(reason)}`);
            if (argv.includes("--debug")) console.error(reason);
            exitCode = EXIT.FAILED;
        }
    }
    // matter.js may keep timers or sockets for a moment; everything of ours is closed and written by now
    process.exitCode = exitCode;
    setTimeout(() => process.exit(exitCode), 1000).unref();
}

async function run(argv, signal) {
    const [command, ...rest] = argv;
    if (!command || command === "help" || command === "--help" || command === "-h") {
        process.stdout.write(USAGE);
        return command ? EXIT.OK : EXIT.USAGE;
    }
    if (!Object.hasOwn(COMMANDS, command)) throw new UsageError(`Unknown command "${command}"; see buzzerctl --help`);

    let options, positionals;
    try {
        ({ values: options, positionals } = parseArgs({
            args: rest,
            options: { ...COMMANDS[command], debug: { type: "boolean" }, help: { type: "boolean", short: "h" } },
            allowPositionals: true,
        }));
    } catch (error) {
        throw new UsageError(error.message);
    }
    if (options.help) {
        process.stdout.write(USAGE);
        return EXIT.OK;
    }
    const expected = { list: 0, update: 2 }[command] ?? 1;
    if (positionals.length > expected && command === "pair") {
        throw new UsageError("Do not pass the pairing code as an argument; it is asked for");
    }
    if (positionals.length !== expected) throw new UsageError(`Wrong number of arguments; see buzzerctl --help`);

    const { default: action } = await import(`./commands/${command}.js`);
    return action({ state: new State(), options, args: positionals, signal });
}

/** Parses a positive number option. */
export function numberOption(value, name, { min = 0, integer = false } = {}) {
    const number = Number(value);
    if (!Number.isFinite(number) || number < min || (integer && !Number.isInteger(number))) {
        throw new UsageError(`--${name} must be ${integer ? "a whole number" : "a number"} of at least ${min}`);
    }
    return number;
}
