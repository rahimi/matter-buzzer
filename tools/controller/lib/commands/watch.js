import { appendFileSync, chmodSync, existsSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { numberOption } from "../cli.js";
import { Controller } from "../controller.js";
import { EXIT, UsageError, explain } from "../errors.js";
import { isUnreachable, readStatus } from "../status.js";

const MINIMUM_MINUTES = 5;

const CSV_COLUMNS = [
    "time", "reachable", "error", "softwareVersion", "softwareVersionString", "uptimeSeconds", "rebootCount",
    "bootReason", "batteryMillivolts", "batteryPercent", "batteryLevel", "threadRole", "parentRssiAverage",
    "parentRssiLast", "parentLqi", "detachedCount", "attachAttemptCount", "parentChangeCount", "txTotal", "txRetries",
    "txDirectRetriesExpired", "txIndirectRetriesExpired", "txErrorsCca", "txErrorsAbort", "txErrorsBusyChannel",
    "faults",
]; // prettier-ignore

const csvCell = value => {
    const text = Array.isArray(value) ? value.join("; ") : String(value ?? "");
    return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
};

export default async function watch({ state, options, args: [name], signal }) {
    const record = state.device(name);
    const minutes = numberOption(options.interval, "interval");
    if (minutes < MINIMUM_MINUTES && !options["allow-short-interval"]) {
        throw new UsageError(`--interval must be at least ${MINIMUM_MINUTES} minutes: every read costs battery`);
    }
    const count = options.count === undefined ? Infinity : numberOption(options.count, "count", { min: 1, integer: true });
    const format = options.format ?? (options.output?.endsWith(".csv") ? "csv" : "jsonl");
    if (!["jsonl", "csv"].includes(format)) throw new UsageError("--format must be jsonl or csv");
    const file = resolve(options.output ?? join(state.logsDir, `${name}-status.${format}`));

    const append = row => {
        const empty = !existsSync(file) || statSync(file).size === 0;
        let text = "";
        if (format === "csv") {
            if (empty) text += `${CSV_COLUMNS.join(",")}\n`;
            text += `${CSV_COLUMNS.map(column => csvCell(row[column])).join(",")}\n`;
        } else {
            text = `${JSON.stringify(row)}\n`;
        }
        appendFileSync(file, text, { mode: 0o600 });
        if (!options.output) chmodSync(file, 0o600);
    };

    console.error(`Recording "${name}" every ${minutes} min to ${file}; stop with Ctrl-C`);
    for (let done = 0; done < count && !signal.aborted; ) {
        const started = Date.now();
        const time = new Date(started).toISOString();
        let row;
        try {
            // Everything is closed between two reads: other commands can run, and no session is kept alive
            const status = await state.exclusive(
                () =>
                    Controller.use(state, options, controller =>
                        readStatus(controller.peer(record), controller.matter.clusters, { signal }),
                    ),
                { signal },
            );
            row = { time, reachable: true, ...status };
        } catch (error) {
            if (signal.aborted) break;
            if (error.exitCode === EXIT.LOCKED) {
                // Another command, for example an update, is talking to the device; that says nothing about its health
                row = { time, reachable: null, error: explain(error) };
            } else if (isUnreachable(error)) {
                row = { time, reachable: false, error: explain(error) };
            } else {
                row = { time, reachable: null, error: explain(error) };
            }
        }
        append(row);
        console.error(`${time}  ${summary(row)}`);
        if (++done >= count) break;
        await sleep(Math.max(0, started + minutes * 60_000 - Date.now()), undefined, { signal }).catch(() => {});
    }
    return EXIT.OK;
}

function summary(row) {
    if (!row.reachable) return `${row.reachable === false ? "UNREACHABLE" : "no reading"}: ${row.error}`;
    return (
        `up ${row.uptimeSeconds} s, ${row.batteryMillivolts} mV, RSSI ${row.parentRssiAverage}, ` +
        `detached ${row.detachedCount}, retries ${row.txRetries}/${row.txTotal}` +
        (row.faults.length ? `, FAULTS ${row.faults.join("; ")}` : "")
    );
}
