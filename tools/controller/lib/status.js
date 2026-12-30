import { EXIT } from "./errors.js";

const T = "ThreadNetworkDiagnostics";
const G = "GeneralDiagnostics";
const P = "PowerSource";

/** 25 attributes in three read requests. Everything is on endpoint 0, the only one this controller may read. */
const ATTRIBUTES = {
    softwareVersion: [0, "BasicInformation", "softwareVersion"],
    softwareVersionString: [0, "BasicInformation", "softwareVersionString"],
    uptimeSeconds: [0, G, "upTime"],
    rebootCount: [0, G, "rebootCount"],
    bootReason: [0, G, "bootReason"],
    hardwareFaults: [0, G, "activeHardwareFaults"],
    radioFaults: [0, G, "activeRadioFaults"],
    networkFaults: [0, G, "activeNetworkFaults"],
    batteryMillivolts: [0, P, "batVoltage"],

    batteryPercent: [0, P, "batPercentRemaining"],
    batteryLevel: [0, P, "batChargeLevel"],
    batteryFaults: [0, P, "activeBatFaults"],
    threadRole: [0, T, "routingRole"],
    neighborTable: [0, T, "neighborTable"],
    detachedCount: [0, T, "detachedRoleCount"],
    attachAttemptCount: [0, T, "attachAttemptCount"],
    parentChangeCount: [0, T, "parentChangeCount"],
    threadFaults: [0, T, "activeNetworkFaultsList"],

    txTotal: [0, T, "txTotalCount"],
    txRetries: [0, T, "txRetryCount"],
    txDirectRetriesExpired: [0, T, "txDirectMaxRetryExpiryCount"],
    txIndirectRetriesExpired: [0, T, "txIndirectMaxRetryExpiryCount"],
    txErrorsCca: [0, T, "txErrCcaCount"],
    txErrorsAbort: [0, T, "txErrAbortCount"],
    txErrorsBusyChannel: [0, T, "txErrBusyChannelCount"],
};

/** Reads the status once. Values the device does not have are null and listed in `unsupported`. */
export async function readStatus(device, clusters, options) {
    const results = await device.read(ATTRIBUTES, options);
    const { BootReason, HardwareFault, RadioFault, NetworkFault } = clusters.GeneralDiagnostics;
    const { RoutingRole, NetworkFault: ThreadFault } = clusters.ThreadNetworkDiagnostics;
    const { BatChargeLevel, BatFault } = clusters.PowerSource;

    const unsupported = Object.keys(results).filter(key => results[key].status !== undefined);
    const raw = key => results[key].value ?? null;
    const named = (type, value) => (value === null ? null : (type[value] ?? `unknown (${value})`));
    const list = (type, value) => value?.map(item => named(type, item)) ?? null;
    const number = value => (typeof value === "bigint" ? Number(value) : value);

    // A Thread child has exactly one neighbour, its parent. A router lists its children as well.
    const neighbors = raw("neighborTable");
    const parents = neighbors?.filter(({ isChild }) => !isChild) ?? [];
    const parent = ["SleepyEndDevice", "EndDevice"].includes(RoutingRole[raw("threadRole")]) ? parents[0] : undefined;
    const percent = raw("batteryPercent");
    const faultLists = {
        hardware: list(HardwareFault, raw("hardwareFaults")),
        radio: list(RadioFault, raw("radioFaults")),
        network: list(NetworkFault, raw("networkFaults")),
        battery: list(BatFault, raw("batteryFaults")),
        thread: list(ThreadFault, raw("threadFaults")),
    };

    return {
        softwareVersion: raw("softwareVersion"),
        softwareVersionString: raw("softwareVersionString"),
        uptimeSeconds: number(raw("uptimeSeconds")),
        rebootCount: raw("rebootCount"),
        bootReason: named(BootReason, raw("bootReason")),
        batteryMillivolts: raw("batteryMillivolts"),
        batteryPercent: percent === null ? null : percent / 2, // reported in half percent
        batteryLevel: named(BatChargeLevel, raw("batteryLevel")),
        threadRole: named(RoutingRole, raw("threadRole")),
        parentRssiAverage: parent?.averageRssi ?? null,
        parentRssiLast: parent?.lastRssi ?? null,
        parentLqi: parent?.lqi ?? null,
        detachedCount: raw("detachedCount"),
        attachAttemptCount: raw("attachAttemptCount"),
        parentChangeCount: raw("parentChangeCount"),
        txTotal: raw("txTotal"),
        txRetries: raw("txRetries"),
        txDirectRetriesExpired: raw("txDirectRetriesExpired"),
        txIndirectRetriesExpired: raw("txIndirectRetriesExpired"),
        txErrorsCca: raw("txErrorsCca"),
        txErrorsAbort: raw("txErrorsAbort"),
        txErrorsBusyChannel: raw("txErrorsBusyChannel"),
        faults: Object.entries(faultLists).flatMap(([kind, faults]) => (faults ?? []).map(fault => `${kind}: ${fault}`)),
        unsupported,
    };
}

function duration(seconds) {
    const days = Math.floor(seconds / 86400);
    const hours = Math.floor((seconds % 86400) / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);
    if (days) return `${days} d ${hours} h`;
    if (hours) return `${hours} h ${minutes} min`;
    return minutes ? `${minutes} min` : `${seconds} s`;
}

export function formatStatus(name, status) {
    const show = (value, format = String) => (value === null ? "not reported" : format(value));
    const line = (label, text) => `  ${label.padEnd(16)}${text}`;
    const percentOf = status.txTotal ? ` (${((100 * status.txRetries) / status.txTotal).toFixed(1)} %)` : "";
    const lines = [
        name,
        line("Software", `${show(status.softwareVersionString)} (${show(status.softwareVersion)})`),
        line(
            "Running", // boot reason and counter tell a crash from a planned restart
            `${show(status.uptimeSeconds, duration)}, ${show(status.rebootCount)} reboots, last: ${show(status.bootReason)}`,
        ),
        line(
            "Battery",
            `${show(status.batteryMillivolts, v => `${(v / 1000).toFixed(3)} V`)}, ` +
                `${show(status.batteryPercent, v => `${v} %`)}, level ${show(status.batteryLevel)}`,
        ),
        line(
            "Thread",
            `${show(status.threadRole)}, parent RSSI ${show(status.parentRssiAverage, v => `${v} dBm`)} average / ` +
                `${show(status.parentRssiLast, v => `${v} dBm`)} last, LQI ${show(status.parentLqi)}`,
        ),
        line(
            "Connection",
            `${show(status.detachedCount)} times detached, ${show(status.attachAttemptCount)} attach attempts, ` +
                `${show(status.parentChangeCount)} parent changes`,
        ),
        line(
            "Transmissions",
            `${show(status.txTotal)} total, ${show(status.txRetries)} retries${percentOf}, given up: ` +
                `${show(status.txDirectRetriesExpired)} direct, ${show(status.txIndirectRetriesExpired)} indirect`,
        ),
        line(
            "Transmit errors",
            `${show(status.txErrorsCca)} CCA, ${show(status.txErrorsAbort)} abort, ` +
                `${show(status.txErrorsBusyChannel)} busy channel`,
        ),
        line("Active faults", status.faults.join(", ") || "none"),
    ];
    if (status.unsupported.length) lines.push(line("Not supported", status.unsupported.join(", ")));
    return lines.join("\n");
}

export const isUnreachable = error => error?.exitCode === EXIT.UNREACHABLE;
