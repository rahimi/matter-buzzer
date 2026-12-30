// OTA Software Update Provider for exactly one image and one device.
//
// matter.js ships OtaSoftwareUpdateProviderServer, but it depends on SoftwareUpdateManager, which needs a permanent
// subscription to every device and asks the DCL on the internet. Neither is acceptable here, so only the cluster
// definition, the image reader and the BDX protocol of matter.js are used.
import { randomBytes } from "node:crypto";
import { cancelTransfer } from "./bdx.js";

export const PROVIDER_ENDPOINT = 1;
const BLOB = "image";

export function createProvider(matter) {
    const {
        BdxProtocol,
        DescriptorServer,
        Flow,
        MemoryBlobStorageDriver,
        Millis,
        Minutes,
        NodeSession,
        OtaProviderEndpoint,
        OtaSoftwareUpdateProviderBehavior,
        PeerAddress,
        PersistedFileDesignator,
        ScopedStorage,
        types: { BdxMessageType },
        clusters: { OtaSoftwareUpdateProvider },
    } = matter;

    /** What is offered; set by offer(). */
    const job = { peer: undefined, image: undefined, storage: undefined, listener: undefined, registration: undefined };
    const report = (event, detail) => job.listener?.(event, detail);

    class Provider extends OtaSoftwareUpdateProviderBehavior {
        async initialize() {
            (await this.agent.load(DescriptorServer)).addDeviceTypes("OtaProvider");
        }

        #peer() {
            const { session } = this.context;
            NodeSession.assert(session);
            return session.peerAddress;
        }

        async queryImage({ vendorId, productId, softwareVersion, protocolsSupported }) {
            const { Status, DownloadProtocol } = OtaSoftwareUpdateProvider;
            const peer = this.#peer();
            if (!job.peer || !PeerAddress.is(peer, job.peer)) return { status: Status.NotAvailable };
            const { header } = job.image;
            report("query", { softwareVersion });
            if (vendorId !== header.vendorId || productId !== header.productId || softwareVersion >= header.softwareVersion) {
                return { status: Status.NotAvailable };
            }
            if (!protocolsSupported.includes(DownloadProtocol.BdxSynchronous)) {
                report("unsupported");
                return { status: Status.DownloadProtocolNotSupported };
            }

            const bdx = this.env.get(BdxProtocol);
            // After a power loss or a lost connection the old transfer still counts as active here for up to five
            // minutes and the device would be told "busy". It asks again, so the old one is over: drop it.
            await bdx.disablePeerForScope(peer, job.storage, true);
            const file = new PersistedFileDesignator(BLOB, job.storage);
            job.registration = bdx.enablePeerForScope(peer, job.storage, {
                allowedInitMessages: [BdxMessageType.ReceiveInit],
                fileDesignators: [file.text],
                preferredDriverModes: [Flow.DriverMode.ReceiverDrive],
                messageTimeout: Minutes(5),
                additionalMrpDelay: Millis(1500), // a sleepy device fetches each block when it polls
            });
            return {
                status: Status.UpdateAvailable,
                imageUri: file.asBdxUri(this.context.session.associatedFabric.rootNodeId),
                softwareVersion: header.softwareVersion,
                softwareVersionString: header.softwareVersionString,
                updateToken: randomBytes(32),
            };
        }

        async applyUpdateRequest({ newVersion }) {
            const { ApplyUpdateAction } = OtaSoftwareUpdateProvider;
            const peer = this.#peer();
            // The token is not compared: a device may apply an image it downloaded before this command was restarted
            if (!job.peer || !PeerAddress.is(peer, job.peer) || newVersion !== job.image.header.softwareVersion) {
                return { action: ApplyUpdateAction.Discontinue, delayedActionTime: 0 };
            }
            report("apply");
            return { action: ApplyUpdateAction.Proceed, delayedActionTime: 0 };
        }

        notifyUpdateApplied({ softwareVersion }) {
            if (job.peer && PeerAddress.is(this.#peer(), job.peer)) report("applied", { softwareVersion });
        }
    }

    const part = {
        type: OtaProviderEndpoint.with(Provider),
        id: "ota",
        number: PROVIDER_ENDPOINT,
    };

    return {
        part,

        /** Starts to offer the image to `peer`; `listener(event, detail)` is told what the device does. */
        async offer(controller, peer, image, listener) {
            const blobs = new MemoryBlobStorageDriver();
            blobs.setBytes([], BLOB, image.bytes);
            Object.assign(job, { image, listener, storage: new ScopedStorage(blobs, [], "ota"), peer });

            // The device needs access to the provider cluster on *this* node: only it, only that cluster, and not stored
            // longer than necessary
            const { AccessControl } = matter.clusters;
            const { node } = controller;
            const others = node.state.accessControl.acl.filter(entry => !isProviderEntry(entry));
            await node.set({
                accessControl: {
                    acl: [
                        ...others,
                        {
                            fabricIndex: peer.fabricIndex,
                            privilege: AccessControl.AccessControlEntryPrivilege.Operate,
                            authMode: AccessControl.AccessControlEntryAuthMode.Case,
                            subjects: [peer.nodeId],
                            targets: [
                                { cluster: OtaSoftwareUpdateProvider.id, endpoint: PROVIDER_ENDPOINT, deviceType: null },
                            ],
                        },
                    ],
                },
            });

            const bdx = node.env.get(BdxProtocol);
            const onSession = (session, scope) => {
                if (scope !== "ota" || !PeerAddress.is(session.peerAddress, peer)) return;
                let done = false;
                report("download", { sent: 0 });
                session.progressInfo.on(sent => report("progress", { sent }));
                session.progressFinished.on(() => {
                    done = true;
                    report("downloaded");
                });
                session.closed.on(() => {
                    if (!done) report("broken");
                });
            };
            bdx.sessionStarted.on(onSession);

            return async () => {
                job.peer = job.listener = undefined;
                bdx.sessionStarted.off(onSession);
                await cancelTransfer(bdx, peer, "ota", job.registration);
                await bdx.disablePeerForScope(peer, job.storage, true);
                await node.set({ accessControl: { acl: node.state.accessControl.acl.filter(e => !isProviderEntry(e)) } });
            };
        },
    };

    function isProviderEntry({ targets }) {
        return targets?.length === 1 && targets[0].cluster === OtaSoftwareUpdateProvider.id;
    }
}
