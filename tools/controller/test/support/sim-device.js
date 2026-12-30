// Simulated battery powered door opener, for tests only.
//
// Same data model as the real device as far as this tool uses it: Door Lock on endpoint 1, Boolean State on endpoint 2,
// Power Source, diagnostics, Diagnostic Logs and an OTA requestor on endpoint 0, test vendor 0xFFF1, product 0x8006.
//
// It binds to ::1 only and restricts mDNS to lo0, so nothing it does reaches the real network. A "radio" in front of
// its UDP socket delivers packets only at poll times and can lose them, to imitate a sleepy Thread device.
//
// Started with child_process.fork() it is controlled through IPC messages, see `commands` below.
//
//   node test/support/sim-device.js --storage DIR --port 5590 [--version 1] [--version-string 1.0.0]
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

const { values: args } = parseArgs({
    options: {
        storage: { type: "string" },
        port: { type: "string", default: "5590" },
        version: { type: "string", default: "1" },
        "version-string": { type: "string", default: "1.0.0" },
        passcode: { type: "string", default: "20202021" },
        discriminator: { type: "string", default: "3840" },
        "product-id": { type: "string", default: "0x8006" },
        "slow-poll": { type: "string", default: "0" }, // ms; 0 = always listening
        "fast-poll": { type: "string", default: "0" },
        loss: { type: "string", default: "0" }, // 0..1, applies to both directions
        "query-delay": { type: "string", default: "1" }, // s between AnnounceOTAProvider and QueryImage
        "ignore-acl-write": { type: "boolean", default: false }, // a device that silently keeps the default entry
        verbose: { type: "boolean", default: false },
    },
});
if (!args.storage) {
    console.error("--storage is required");
    process.exit(2);
}
process.umask(0o077);
mkdirSync(args.storage, { recursive: true });

const { config } = await import("@matter/nodejs/config");
config.loadProcessArgv = false;
config.loadProcessEnv = false;
config.loadConfigFile = false;
config.trapProcessSignals = false;
config.setProcessExitCodeOnError = false;
config.defaultStoragePath = args.storage;

const { Environment, Logger, LogLevel, Network, Seconds, MemoryBlobStorageDriver, ServerNode, Bytes, Observable } =
    await import("@matter/main");
const { NodeJsNetwork } = await import("@matter/nodejs");
const { DoorLockDevice } = await import("@matter/main/devices/door-lock");
const { DoorLockServer } = await import("@matter/main/behaviors/door-lock");
const { ContactSensorDevice } = await import("@matter/main/devices/contact-sensor");
const { PowerSourceServer } = await import("@matter/main/behaviors/power-source");
const { ThreadNetworkDiagnosticsServer } = await import("@matter/main/behaviors/thread-network-diagnostics");
const { DiagnosticLogsBehavior } = await import("@matter/main/behaviors/diagnostic-logs");
const { OtaSoftwareUpdateRequestorServer } = await import("@matter/main/behaviors/ota-software-update-requestor");
const { NetworkCommissioningServer } = await import("@matter/main/behaviors/network-commissioning");
const { AccessControlServer } = await import("@matter/main/behaviors/access-control");
const {
    BdxClient,
    BdxMessenger,
    BdxProtocol,
    ExchangeManager,
    FileDesignator,
    Flow,
    PersistedFileDesignator,
    SessionManager,
} = await import("@matter/main/protocol");
const { InteractionServer } = await import("@matter/node");
const { BDX_PROTOCOL_ID } = await import("@matter/main/types");
const { DiagnosticLogs } = await import("@matter/main/clusters/diagnostic-logs");

Logger.level = args.verbose ? LogLevel.DEBUG : LogLevel.ERROR;
Logger.format = "plain";

// ---------------------------------------------------------------------------------------------------------------------
const REBOOT_EXIT_CODE = 75;

// Persistent "flash" of the simulated device, apart from what matter.js stores itself
const flashFile = join(args.storage, "sim-flash.json");
let flash = { version: Number(args.version), versionString: args["version-string"], boots: 0, bootReason: 1 };
try {
    flash = JSON.parse(readFileSync(flashFile, "utf8"));
} catch {
    // first start
}
flash.boots++;
const { bootReason } = flash;
flash.bootReason = 1; // unless an update sets it before the next start
const saveFlash = () => writeFileSync(flashFile, JSON.stringify(flash));
saveFlash();

const stats = {
    lockCommands: 0,
    unlockCommands: 0,
    reads: [], // [{fabric, paths: ["0/40/9", "*/*/*"]}]
    subscribes: 0,
    writes: 0,
    invokes: [], // ["0/50/0"]
    otaBytes: 0,
    otaDownloads: 0,
    logRequests: 0,
};

// ---------------------------------------------------------------------------------------------------------------------
// Sleepy radio
const radio = {
    offline: false,
    slowPoll: Number(args["slow-poll"]),
    fastPoll: Number(args["fast-poll"]),
    loss: Number(args.loss),
    lastActivity: 0,
    dropped: 0,
};
const ACTIVE_THRESHOLD = 4000;
function nextPollDelay() {
    const now = Date.now();
    const interval = now - radio.lastActivity < ACTIVE_THRESHOLD ? radio.fastPoll : radio.slowPoll;
    return interval ? interval - (now % interval) : 0;
}
const lost = () => {
    if (radio.offline || Math.random() < radio.loss) {
        radio.dropped++;
        return true;
    }
    return false;
};
class RadioNetwork extends NodeJsNetwork {
    /** Advertise ::1 only, the one address the socket is bound to; the MAC address makes a host name of its own. */
    getIpMac(netInterface) {
        const details = super.getIpMac(netInterface);
        return details && { ...details, mac: "02:00:00:00:00:01", ipV4: [], ipV6: ["::1"] };
    }

    async createUdpSocket(options) {
        const socket = await super.createUdpSocket(options);
        const isMdns = options.listeningPort === 5353;
        const onData = socket.onData.bind(socket);
        const send = socket.send.bind(socket);
        socket.onData = listener =>
            onData((netInterface, address, port, data) => {
                if (isMdns) {
                    if (!radio.offline) listener(netInterface, address, port, data);
                    return;
                }
                if (lost()) return;
                const deliver = () => {
                    if (radio.offline) return;
                    radio.lastActivity = Date.now();
                    listener(netInterface, address, port, data);
                };
                const delay = nextPollDelay();
                if (delay) setTimeout(deliver, delay);
                else deliver();
            });
        socket.send = async (...sendArgs) => {
            if (isMdns ? radio.offline : lost()) return;
            return send(...sendArgs);
        };
        return socket;
    }
}
const env = Environment.default;
env.set(Network, new RadioNetwork());
env.vars.set("mdns.networkInterface", "lo0");

// ---------------------------------------------------------------------------------------------------------------------
// Count what clients ask for
const pathOf = ({ endpointId, clusterId, attributeId, commandId }) =>
    [endpointId, clusterId, attributeId ?? commandId].map(id => id ?? "*").join("/");
const { handleReadRequest, handleSubscribeRequest, handleWriteRequest, handleInvokeRequest } =
    InteractionServer.prototype;
InteractionServer.prototype.handleReadRequest = function (exchange, request, ...rest) {
    stats.reads.push({
        fabric: exchange.session.fabric?.fabricIndex ?? 0,
        paths: (request.attributeRequests ?? []).map(pathOf),
    });
    return handleReadRequest.call(this, exchange, request, ...rest);
};
InteractionServer.prototype.handleSubscribeRequest = function (...params) {
    stats.subscribes++;
    return handleSubscribeRequest.apply(this, params);
};
InteractionServer.prototype.handleWriteRequest = function (...params) {
    stats.writes++;
    return handleWriteRequest.apply(this, params);
};
InteractionServer.prototype.handleInvokeRequest = function (exchange, request, ...rest) {
    for (const { commandPath } of request.invokeRequests) stats.invokes.push(pathOf(commandPath));
    return handleInvokeRequest.call(this, exchange, request, ...rest);
};

// ---------------------------------------------------------------------------------------------------------------------
// Behaviors
class SimLock extends DoorLockServer {
    lockDoor() {
        stats.lockCommands++;
        this.state.lockState = 1;
    }
    unlockDoor() {
        stats.unlockCommands++;
        this.state.lockState = 2;
    }
}

/** Logs: crash = short (inline), network = long (BDX or truncated), enduser = none. */
const logs = {
    1: { text: "" },
    2: { text: Array.from({ length: 1500 }, (_, i) => `[${String(i).padStart(6, "0")}] radio: poll ok\n`).join("") },
    3: { text: "*** simulated fault: reason 3, pc 0x0001a2b4 ***\n" },
};
const logOptions = { bdx: true, busy: 0, abortAfter: 0 };
const MAX_INLINE = 1024;
class SimDiagnosticLogs extends DiagnosticLogsBehavior {
    async retrieveLogsRequest({ intent, requestedProtocol, transferFileDesignator }) {
        stats.logRequests++;
        const { Status, TransferProtocol } = DiagnosticLogs;
        const empty = Bytes.fromString("");
        if (logOptions.busy > 0) {
            logOptions.busy--;
            return { status: Status.Busy, logContent: empty };
        }
        const data = Bytes.fromString(logs[Number(intent) + 1]?.text ?? "");
        const bytes = Bytes.of(data);
        if (!bytes.length) return { status: Status.NoLogs, logContent: empty };
        const inline = { status: Status.Exhausted, logContent: bytes.slice(0, MAX_INLINE) };
        if (bytes.length <= MAX_INLINE || requestedProtocol !== TransferProtocol.Bdx || !logOptions.bdx) return inline;

        const { session } = this.context;
        const messenger = new BdxMessenger(
            this.env.get(ExchangeManager).initiateExchangeForSession(session, BDX_PROTOCOL_ID),
        );
        const blobs = new MemoryBlobStorageDriver();
        blobs.setBytes([], "log", bytes);
        const client = BdxClient.asSender(messenger, {
            fileDesignator: new PersistedFileDesignator("log", blobs),
            transferFileDesignator: new FileDesignator(transferFileDesignator),
            preferredDriverModes: [Flow.DriverMode.SenderDrive],
        });
        if (logOptions.abortAfter) {
            client.progressInfo.on(sent => {
                if (sent > logOptions.abortAfter) radio.offline = true;
            });
        }
        // Answer the command once the transfer was accepted and send the blocks afterwards, as the CHIP SDK does
        const accepted = new Promise((resolve, reject) => {
            const transfer = client.processTransfer();
            client.progressInfo.once(resolve);
            transfer.then(resolve, reject).finally(() => messenger.close());
        });
        await accepted;
        return { status: Status.Success, logContent: empty };
    }
}

const updateReady = Observable();
class SimOtaRequestor extends OtaSoftwareUpdateRequestorServer {
    async applyUpdate(newVersion, fileDesignator) {
        const header = await this.validateUpdateFile(newVersion);
        await fileDesignator.delete();
        if (simOptions.rejectImage) {
            flash.bootReason = 6; // a bootloader that refuses the image: the device restarts with what it had
        } else {
            flash.version = header.softwareVersion;
            flash.versionString = header.softwareVersionString;
            flash.bootReason = 5;
        }
        saveFlash();
        updateReady.emit();
    }
}
const simOptions = { rejectImage: false };

class SimAccessControl extends AccessControlServer {
    initialize() {
        const result = super.initialize();
        if (args["ignore-acl-write"]) {
            this.reactTo(this.events.acl$Changing, value => {
                for (const entry of value) if (entry.targets) entry.targets = null;
            });
        }
        return result;
    }
}

/** Only there so that a controller treats the device as a Thread device; the network cannot be changed. */
class SimNetworkCommissioning extends NetworkCommissioningServer.with("ThreadNetworkInterface") {}

let node;
async function boot() {
    const Root = ServerNode.RootEndpointWithoutGroupcast.with(
        PowerSourceServer.with("Battery"),
        ThreadNetworkDiagnosticsServer.with("PacketCounts", "ErrorCounts", "MleCounts", "MacCounts"),
        SimDiagnosticLogs,
        SimOtaRequestor,
        SimAccessControl,
        SimNetworkCommissioning,
    );
    const pick = () => Math.floor(Math.random() * 100);
    node = await ServerNode.create(Root, {
        id: "sim",
        network: { port: Number(args.port), ipv4: false, listeningAddressIpv6: "::1", ble: false },
        commissioning: { passcode: Number(args.passcode), discriminator: Number(args.discriminator) },
        productDescription: { name: "Simulated opener", deviceType: DoorLockDevice.deviceType },
        basicInformation: {
            vendorId: 0xfff1,
            vendorName: "Test",
            productId: Number(args["product-id"]),
            productName: "Simulated opener",
            serialNumber: "SIM-1",
            uniqueId: "sim-1",
            hardwareVersion: 1,
            softwareVersion: flash.version,
            softwareVersionString: flash.versionString,
        },
        powerSource: {
            status: 1,
            order: 0,
            description: "Battery",
            batVoltage: 3912,
            batPercentRemaining: 163,
            batChargeLevel: 0,
            batReplacementNeeded: false,
            batReplaceability: 1,
            activeBatFaults: [],
        },
        generalDiagnostics: { bootReason, activeRadioFaults: [] },
        threadNetworkDiagnostics: {
            channel: 15,
            routingRole: 2,
            networkName: "sim",
            panId: 1,
            extendedPanId: 1n,
            meshLocalPrefix: null,
            neighborTable: [
                {
                    extAddress: 0x1122334455667788n,
                    age: 3,
                    rloc16: 0x5400,
                    linkFrameCounter: 1000,
                    mleFrameCounter: 100,
                    lqi: 3,
                    averageRssi: -71,
                    lastRssi: -69,
                    frameErrorRate: 2,
                    messageErrorRate: 0,
                    rxOnWhenIdle: true,
                    fullThreadDevice: true,
                    fullNetworkData: true,
                    isChild: false,
                },
            ],
            routeTable: [],
            partitionId: 1,
            weighting: 64,
            dataVersion: 1,
            stableDataVersion: 1,
            leaderRouterId: 21,
            overrunCount: 0,
            detachedRoleCount: 2,
            attachAttemptCount: 5,
            parentChangeCount: 1,
            txTotalCount: 4321,
            txRetryCount: 87,
            txErrCcaCount: pick(),
            txErrAbortCount: 0,
            txErrBusyChannelCount: 1,
            txDirectMaxRetryExpiryCount: 4,
            securityPolicy: null,
            operationalDatasetComponents: null,
            activeNetworkFaultsList: [],
        },
        networkCommissioning: {
            maxNetworks: 1,
            networks: [{ networkId: Bytes.fromHex("0000000000000001"), connected: true }],
            scanMaxTimeSeconds: 10,
            connectMaxTimeSeconds: 20,
            interfaceEnabled: true,
            lastNetworkingStatus: 0,
            lastNetworkId: Bytes.fromHex("0000000000000001"),
            lastConnectErrorValue: null,
            supportedThreadFeatures: {},
            threadVersion: 4,
        },
        otaSoftwareUpdateRequestor: {
            updatePossible: true,
            announcedUpdateQueryDelay: Seconds(Number(args["query-delay"])),
            minimumQueryInterval: Seconds(1),
            minimumApplyDelay: Seconds(1),
        },
        parts: [
            {
                type: DoorLockDevice.with(SimLock),
                id: "lock",
                number: 1,
                doorLock: {
                    lockState: 1,
                    lockType: 0,
                    actuatorEnabled: true,
                    operatingMode: 0,
                    supportedOperatingModes: { normal: false, vacation: true, privacy: true, noRemoteLockUnlock: false, passage: true, alwaysSet: 2047 },
                },
            },
            { type: ContactSensorDevice, id: "ring", number: 2, booleanState: { stateValue: false } },
        ],
    });
    node.env.get(BdxProtocol); // make sure incoming BDX is handled
    await node.start();
}

/** A reset or a power loss: the process ends without any goodbye, whoever started it has to start it again. */
function reboot({ offlineMs = 500 } = {}) {
    send({ event: "reboot", offlineMs });
    setTimeout(() => process.exit(REBOOT_EXIT_CODE), 20);
}
updateReady.on(() => {
    setTimeout(() => reboot(), 300); // time to store the state and to answer
});

function acl() {
    return node.state.accessControl.acl.map(entry => ({
        fabricIndex: Number(entry.fabricIndex),
        privilege: entry.privilege,
        authMode: entry.authMode,
        subjects: entry.subjects?.map(String) ?? null,
        targets: entry.targets?.map(t => ({ cluster: t.cluster, endpoint: t.endpoint, deviceType: t.deviceType })) ?? null,
    }));
}

const commands = {
    stats: () => stats,
    resetStats: () => {
        Object.assign(stats, { reads: [], subscribes: 0, writes: 0, invokes: [], logRequests: 0 });
    },
    state: () => ({
        version: node.state.basicInformation.softwareVersion,
        boots: flash.boots,
        acl: acl(),
        fabrics: node.state.operationalCredentials.fabrics.map(f => ({ index: Number(f.fabricIndex), label: f.label })),
        subscriptions: [...node.env.get(SessionManager).sessions].reduce((n, s) => n + s.subscriptions.size, 0),
        defaultOtaProviders: node.state.otaSoftwareUpdateRequestor.defaultOtaProviders.length,
        otaState: node.state.otaSoftwareUpdateRequestor.updateState,
        location: node.state.basicInformation.location,
        regulatoryConfig: node.state.generalCommissioning.regulatoryConfig,
    }),
    radio: options => {
        Object.assign(radio, options);
        return radio;
    },
    logOptions: options => Object.assign(logOptions, options),
    simOptions: options => Object.assign(simOptions, options),
    reboot,
    stop: async () => {
        await node.close();
        setImmediate(() => process.exit(0));
    },
};

function send(message) {
    if (process.connected) process.send(message);
    else console.log(JSON.stringify(message, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
}
process.on("message", async ({ id, cmd, arg }) => {
    try {
        send({ id, result: (await commands[cmd](arg)) ?? null });
    } catch (error) {
        send({ id, error: String(error?.stack ?? error) });
    }
});
process.on("disconnect", () => process.exit(0));
process.on("SIGINT", () => commands.stop());
process.on("SIGTERM", () => commands.stop());

await boot();
send({ event: "ready", port: Number(args.port) });
