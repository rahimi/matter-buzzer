// Stands in for Apple Home: the first administrator of the simulated device, on a fabric of its own.
import { config } from "@matter/nodejs/config";

export async function startHome(storage) {
    config.defaultStoragePath = storage;
    config.loadProcessArgv = false;
    config.loadProcessEnv = false;
    config.loadConfigFile = false;
    config.trapProcessSignals = false;
    config.setProcessExitCodeOnError = false;
    const { Environment, Logger, LogLevel, ServerNode, ControllerBehavior } = await import("@matter/main");
    const { ClientInteraction, Invoke, InvokeResult, PeerCommunicationError, PeerSet } = await import("@matter/main/protocol");
    const { DoorLock } = await import("@matter/main/clusters/door-lock");
    Logger.level = LogLevel.FATAL;
    Environment.default.vars.set("mdns.networkInterface", "lo0");

    const server = await ServerNode.create(ServerNode.RootEndpointWithoutGroupcast.with(ControllerBehavior), {
        id: "home",
        network: { ipv4: false, listeningAddressIpv6: "::1", ble: false },
        commissioning: { enabled: false },
        controller: { adminFabricLabel: "Home", ip: true, ble: false },
    });
    await server.start();

    return {
        async pair({ port, passcode }) {
            const node = await server.peers.forDescriptor({ addresses: [{ type: "udp", ip: "::1", port }] });
            await node.commission({
                passcode,
                autoSubscribe: false,
                onAttestationFailure: true,
                regulatoryCountryCode: "US",
                regulatoryLocation: 2, // IndoorOutdoor
            });
            return {
                /** "Turn On Pairing Mode" */
                async pairingCode() {
                    const window = await node.act(agent => agent.commissioning.openEnhancedCommissioningWindow());
                    return { code: window.manualPairingCode, qr: window.qrPairingCode, passcode: window.passcode };
                },
                /** The device lost its sessions in a restart; a new one saves waiting for the old one to time out. */
                async reconnect() {
                    const peer = node.env.get(PeerSet).for(node.peerAddress);
                    await peer.disconnect(new PeerCommunicationError("The device restarted"));
                },
                async lock() {
                    const interaction = new ClientInteraction({
                        environment: node.env,
                        exchangeProvider: node.env.get(PeerSet).for(node.peerAddress).exchangeProvider,
                    });
                    const request = Invoke.ConcreteCommandRequest({
                        endpoint: 1,
                        cluster: DoorLock,
                        command: "lockDoor",
                        fields: {},
                    });
                    await InvokeResult.responseOfSingleCommand(
                        interaction.invoke(Invoke({ commands: [request], timed: true })),
                    );
                },
            };
        },
        close: () => server.close(),
    };
}
