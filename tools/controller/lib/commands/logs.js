import { randomBytes } from "node:crypto";
import { join, resolve } from "node:path";
import { cancelTransfer } from "../bdx.js";
import { Controller } from "../controller.js";
import { CliError, EXIT, UsageError } from "../errors.js";
import { writePrivateFile } from "../state.js";
import { scaled } from "../timing.js";

const STALL_MS = scaled(90_000);
const MAX_LOG_BYTES = 16 * 1024 * 1024;

export default async function logs({ state, options, args: [name], signal }) {
    const record = state.device(name);
    const intentName = { crash: "CrashLogs", network: "NetworkDiag", enduser: "EndUserSupport" }[options.type];
    if (!intentName) throw new UsageError("--type must be crash, network or enduser");

    const result = await state.exclusive(
        () => Controller.use(state, options, controller => fetch(controller, record, intentName, options, signal)),
        { signal },
    );

    const time = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "Z");
    const suffix = result.complete ? "" : ".partial";
    const file = resolve(options.output ?? join(state.logsDir, `${name}-${options.type}-${time}.log`)) + suffix;
    if (result.bytes.length || result.complete) writePrivateFile(file, result.bytes);
    if (!result.complete) {
        const saved = result.bytes.length ? `; the ${result.bytes.length} bytes that arrived are in ${file}` : "";
        throw new CliError(
            `The log transfer broke off${saved}. The device may have discarded the log, so look before asking again`,
            EXIT.UNREACHABLE,
        );
    }
    console.log(`Saved ${result.bytes.length} bytes (${result.via}) to ${file}`);
    if (result.maybeTruncated) {
        console.error("The device sent the log inside the response; it may have cut it off to fit.");
    }
}

/** Receives one log. Collects in memory what arrives, so an interrupted transfer still yields its beginning. */
async function fetch(controller, record, intentName, { inline }, signal) {
    const { matter } = controller;
    const { BdxProtocol, ScopedStorage, BlobStorageDriver, Millis, Minutes, PeerAddress } = matter;
    const { DiagnosticLogs } = matter.clusters;
    const device = controller.peer(record);

    const chunks = [];
    class Receiver extends BlobStorageDriver {
        initialized = true;
        initialize() {}
        close() {}
        has() {
            return false;
        }
        keys() {
            return [];
        }
        contexts() {
            return [];
        }
        delete() {}
        clearAll() {}
        openBlob() {
            throw new Error("Nothing to read here");
        }
        async writeBlobFromStream(_contexts, _key, stream) {
            for await (const chunk of stream) chunks.push(Buffer.from(matter.Bytes.of(chunk)));
        }
    }

    const bdx = controller.node.env.get(BdxProtocol);
    const storage = new ScopedStorage(new Receiver(), [], "log");
    const designator = `log/${randomBytes(8).toString("hex")}`; // at most 32 characters
    let registration;
    let started = false;
    let lastActivity = Date.now();
    let finish;
    const transfer = new Promise(resolve => (finish = resolve));
    const onStarted = (session, scope) => {
        if (scope !== "log" || !PeerAddress.is(session.peerAddress, device.address)) return;
        started = true;
        let finished = false;
        session.progressInfo.on(() => {
            lastActivity = Date.now();
        });
        session.progressFinished.on(() => {
            finished = true;
        });
        session.closed.on(() => finish(finished));
    };
    if (!inline) {
        registration = bdx.enablePeerForScope(device.address, storage, {
            allowedInitMessages: [matter.types.BdxMessageType.SendInit],
            fileDesignators: [designator],
            maxTransferSize: MAX_LOG_BYTES,
            messageTimeout: Minutes(5),
            additionalMrpDelay: Millis(1500), // the device polls for our acknowledgements
        });
        bdx.sessionStarted.on(onStarted);
    }

    let stall;
    try {
        const { status, logContent } = await device.invoke(
            "DiagnosticLogs",
            "retrieveLogsRequest",
            {
                intent: DiagnosticLogs.Intent[intentName],
                requestedProtocol: DiagnosticLogs.TransferProtocol[inline ? "ResponsePayload" : "Bdx"],
                transferFileDesignator: inline ? undefined : designator,
            },
            { signal, expectedProcessingMs: 30_000 },
        );
        const content = Buffer.from(matter.Bytes.of(logContent ?? new Uint8Array()));

        const { Status } = DiagnosticLogs;
        if (status === Status.NoLogs) throw new CliError("The device has no log of this type", EXIT.NO_LOGS);
        if (status === Status.Busy) throw new CliError("The device is busy with another log request; try again later");
        if (status === Status.Denied) throw new CliError("The device refuses to hand out this log", EXIT.REFUSED);
        if (status !== Status.Success && status !== Status.Exhausted) {
            throw new CliError(`The device answered with the unknown status ${status}`);
        }
        if (content.length || !started) {
            // Exhausted means "this is everything, or everything that fits"; the device does not tell which
            return {
                bytes: content,
                complete: true,
                via: "inline",
                maybeTruncated: status === Status.Exhausted && content.length > 0,
            };
        }

        console.error("The device sends the log as a BDX transfer ...");
        const complete = await Promise.race([
            transfer,
            new Promise(resolve => {
                stall = setInterval(() => {
                    if (signal.aborted || Date.now() - lastActivity > STALL_MS) resolve(false);
                }, 500);
            }),
        ]);
        return { bytes: Buffer.concat(chunks), complete, via: "BDX" };
    } catch (error) {
        if (chunks.length) return { bytes: Buffer.concat(chunks), complete: false, via: "BDX" };
        throw error;
    } finally {
        clearInterval(stall);
        bdx.sessionStarted.off(onStarted);
        await cancelTransfer(bdx, device.address, "log", registration);
    }
}
