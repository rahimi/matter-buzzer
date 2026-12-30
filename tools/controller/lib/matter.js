// Loads matter.js with settings this tool needs. Its configuration must be complete before the first import of the
// library, hence the dynamic imports.
import { State } from "./state.js";

let loaded;

/** Tests set this: UDP bound to ::1 and mDNS limited to lo0, so nothing can reach the real network. */
export const loopbackOnly = process.env.BUZZERCTL_LOOPBACK_ONLY === "1";

export function loadMatter(state, { debug = false } = {}) {
    if (!(state instanceof State)) throw new TypeError("state required");
    return (loaded ??= load(state, debug));
}

async function load(state, debug) {
    const { config } = await import("@matter/nodejs/config");
    config.defaultStoragePath = state.matterDir;
    config.loadConfigFile = false;
    config.loadProcessArgv = false; // our arguments are not matter.js variables
    config.loadProcessEnv = false;
    config.trapProcessSignals = false; // we handle SIGINT, to clean up on the device
    config.setProcessExitCodeOnError = false;

    const main = await import("@matter/main");
    const { Environment, Logger, LogLevel } = main;
    Logger.format = "plain";
    Logger.level = debug ? LogLevel.DEBUG : LogLevel.FATAL;
    Logger.destinations.default.write = text => process.stderr.write(`${text}\n`);

    if (loopbackOnly) Environment.default.vars.set("mdns.networkInterface", "lo0");

    const [
        protocol,
        { ControllerBehavior },
        { AccessControlServer },
        { DescriptorServer },
        { OtaSoftwareUpdateProviderBehavior },
        { OtaProviderEndpoint },
        { AccessControl },
        { BasicInformation },
        { BooleanState },
        { DiagnosticLogs },
        { DoorLock },
        { GeneralCommissioning },
        { GeneralDiagnostics },
        { OtaSoftwareUpdateProvider },
        { OtaSoftwareUpdateRequestor },
        { PowerSource },
        { ThreadNetworkDiagnostics },
        types,
    ] = await Promise.all([
        import("@matter/main/protocol"),
        import("@matter/main/node"),
        import("@matter/main/behaviors/access-control"),
        import("@matter/main/behaviors/descriptor"),
        import("@matter/main/behaviors/ota-software-update-provider"),
        import("@matter/main/endpoints/ota-provider"),
        import("@matter/main/clusters/access-control"),
        import("@matter/main/clusters/basic-information"),
        import("@matter/main/clusters/boolean-state"),
        import("@matter/main/clusters/diagnostic-logs"),
        import("@matter/main/clusters/door-lock"),
        import("@matter/main/clusters/general-commissioning"),
        import("@matter/main/clusters/general-diagnostics"),
        import("@matter/main/clusters/ota-software-update-provider"),
        import("@matter/main/clusters/ota-software-update-requestor"),
        import("@matter/main/clusters/power-source"),
        import("@matter/main/clusters/thread-network-diagnostics"),
        import("@matter/main/types"),
    ]);

    return {
        ...main,
        ...protocol,
        ControllerBehavior,
        AccessControlServer,
        DescriptorServer,
        OtaSoftwareUpdateProviderBehavior,
        OtaProviderEndpoint,
        types,
        clusters: {
            AccessControl,
            BasicInformation,
            BooleanState,
            DiagnosticLogs,
            DoorLock,
            GeneralCommissioning,
            GeneralDiagnostics,
            OtaSoftwareUpdateProvider,
            OtaSoftwareUpdateRequestor,
            PowerSource,
            ThreadNetworkDiagnostics,
        },
    };
}
