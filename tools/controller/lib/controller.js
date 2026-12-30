// The Matter controller of this tool, reduced to what a sleepy battery device tolerates: explicit requests only.
//
// matter.js by default reads the whole device and subscribes to everything after commissioning, and again whenever a
// controller starts. Both are switched off (`autoSubscribe`, `autoStateInitialize`) and all requests go through
// `ClientInteraction` directly, which neither caches nor reads anything on its own.
import { CliError, EXIT, explain } from "./errors.js";
import { loadMatter, loopbackOnly } from "./matter.js";
import { scaled } from "./timing.js";

export const VENDOR_ID = 0xfff1;
export const PRODUCT_ID = 0x8006;

/** Label of our fabric on the device, visible in Home under "Connected Services". */
export const FABRIC_LABEL = "buzzerctl";

const REQUEST_TIMEOUT_MS = scaled(100_000); // includes finding the device and the CASE handshake

/** The only commands this tool can send. Anything else, in particular any Door Lock command, is refused here. */
const ALLOWED_COMMANDS = new Set(["DiagnosticLogs.retrieveLogsRequest", "OtaSoftwareUpdateRequestor.announceOtaProvider"]);

export class Controller {
    /** Opens the controller, runs `action(controller)` and closes it again. The caller holds the state lock. */
    static async use(state, options, action) {
        const matter = await loadMatter(state, options);
        const controller = new Controller(state, matter);
        try {
            await controller.#open(options);
            return await action(controller);
        } finally {
            await controller.#close();
        }
    }

    constructor(state, matter) {
        this.state = state;
        this.matter = matter;
    }

    async #open({ parts = [] } = {}) {
        const { ServerNode, ControllerBehavior, AccessControlServer } = this.matter;
        this.node = await ServerNode.create(
            ServerNode.RootEndpointWithoutGroupcast.with(AccessControlServer, ControllerBehavior),
            {
                id: "controller",
                network: {
                    ipv4: false, // Matter over Thread is IPv6 only
                    ble: false,
                    listeningAddressIpv6: loopbackOnly ? "::1" : undefined,
                },
                commissioning: { enabled: false }, // nobody can pair with this controller
                controller: { adminFabricLabel: FABRIC_LABEL, ip: true, ble: false },
                basicInformation: { productName: "buzzerctl", vendorName: "buzzerctl" },
                parts,
            },
        );
        await this.node.start();
    }

    async #close() {
        try {
            await this.node?.close();
        } finally {
            this.state.enforcePermissions();
        }
    }

    peer({ fabricIndex, nodeId }) {
        const { PeerAddress } = this.matter;
        const address = PeerAddress({ fabricIndex, nodeId: BigInt(nodeId) });
        const node = this.node.peers.get(address);
        if (!node) {
            throw new CliError("The device is in the device list but its pairing data is missing; unpair it --local-only");
        }
        return new Device(this.matter, node, address);
    }
}

export class Device {
    #matter;
    #peer;
    #interaction;

    constructor(matter, node, address) {
        const { PeerSet, ClientInteraction } = matter;
        this.#matter = matter;
        this.node = node;
        this.address = address;
        this.#peer = node.env.get(PeerSet).for(address);
        this.#interaction = new ClientInteraction({
            environment: node.env,
            exchangeProvider: this.#peer.exchangeProvider,
        });
    }

    /**
     * Reads attributes given as { key: [endpoint, clusterName, attributeName] }, at most nine per request as the
     * specification guarantees.
     *
     * @returns {key: {value} | {status}}, where status is the Matter status name of an attribute that was not readable
     */
    async read(wanted, { fabricFiltered = true, ...options } = {}) {
        const { Read } = this.#matter;
        const results = {};
        const entries = Object.entries(wanted);
        for (let start = 0; start < entries.length; start += 9) {
            const batch = entries.slice(start, start + 9);
            const byPath = new Map();
            const requests = batch.map(([key, [endpoint, clusterName, attribute]]) => {
                const cluster = this.#matter.clusters[clusterName];
                byPath.set(`${endpoint}/${cluster.id}/${cluster.attributes[attribute].id}`, key);
                return Read.Attribute({ endpoint, cluster, attributes: [attribute] });
            });
            await this.#request(options, async abort => {
                const request = { ...Read({ fabricFilter: fabricFiltered }, ...requests), abort };
                for await (const chunk of this.#interaction.read(request)) {
                    for await (const report of chunk) {
                        const { endpointId, clusterId, attributeId } = report.path;
                        const key = byPath.get(`${endpointId}/${clusterId}/${attributeId}`);
                        if (key === undefined) continue;
                        if (report.kind === "attr-value") results[key] = { value: report.value };
                        else if (report.kind === "attr-status") results[key] = { status: this.statusName(report.status) };
                    }
                }
            });
            for (const [key] of batch) results[key] ??= { status: "NoAnswer" };
        }
        return results;
    }

    /** Like read(), but fails if an attribute is not readable. */
    async values(wanted, options) {
        const results = await this.read(wanted, options);
        return Object.fromEntries(
            Object.entries(results).map(([key, { value, status }]) => {
                if (status !== undefined) throw new CliError(`The device refused to report ${key}: ${status}`);
                return [key, value];
            }),
        );
    }

    async write(endpoint, clusterName, attribute, value, options) {
        const { Write, WriteResult } = this.#matter;
        await this.#request(options, async abort => {
            const cluster = this.#matter.clusters[clusterName];
            const request = { ...Write(Write.Attribute({ endpoint, cluster, attributes: [attribute], value })), abort };
            WriteResult.assertSuccess(await this.#interaction.write(request));
        });
    }

    async invoke(clusterName, command, fields, { expectedProcessingMs, ...options } = {}) {
        if (!ALLOWED_COMMANDS.has(`${clusterName}.${command}`)) {
            throw new Error(`This tool does not send ${clusterName}.${command}`);
        }
        const { Invoke, InvokeResult, Millis } = this.#matter;
        return this.#request(options, abort => {
            const cluster = this.#matter.clusters[clusterName];
            const request = {
                ...Invoke({
                    commands: [Invoke.ConcreteCommandRequest({ endpoint: 0, cluster, command, fields })],
                    expectedProcessingTime: expectedProcessingMs ? Millis(expectedProcessingMs) : undefined,
                }),
                abort,
            };
            return InvokeResult.responseOfSingleCommand(this.#interaction.invoke(request));
        });
    }

    /** Forgets the current session, for example because the device restarted and lost it. */
    async dropSession() {
        // Without a cause, disconnect() keeps the sessions
        await this.#peer.disconnect(new this.#matter.PeerCommunicationError("Session dropped by buzzerctl"));
    }

    statusName(status) {
        return this.#matter.types.Status[status] ?? `status ${status}`;
    }

    async close() {
        await this.#interaction.close();
    }

    async #request({ timeoutMs = REQUEST_TIMEOUT_MS, signal } = {}, send) {
        const timeout = AbortSignal.timeout(timeoutMs);
        const abort = signal ? AbortSignal.any([signal, timeout]) : timeout;
        try {
            return await send(abort);
        } catch (error) {
            signal?.throwIfAborted();
            if (timeout.aborted) {
                throw new CliError(`The device did not answer within ${Math.round(timeoutMs / 1000)} s`, EXIT.UNREACHABLE);
            }
            throw translate(this.#matter, error);
        }
    }
}

/** Turns errors that only mean "the device cannot be reached" into one kind of CliError. */
export function translate(matter, error) {
    if (error instanceof CliError) return error;
    const { PeerCommunicationError, NetworkError, NoResponseTimeoutError, RetransmissionLimitReachedError, TimeoutError } =
        matter;
    const unreachable = [
        PeerCommunicationError,
        NetworkError,
        NoResponseTimeoutError,
        RetransmissionLimitReachedError,
        TimeoutError,
    ].filter(Boolean);
    for (let e = error; e; e = e.cause) {
        if (unreachable.some(type => e instanceof type)) {
            return new CliError(`The device cannot be reached: ${explain(error)}`, EXIT.UNREACHABLE, { cause: error });
        }
    }
    return error;
}
