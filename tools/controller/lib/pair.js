import { CliError, EXIT, UsageError, explain } from "./errors.js";
import { PRODUCT_ID, VENDOR_ID, translate } from "./controller.js";

const hex = id => `0x${id.toString(16).toUpperCase().padStart(4, "0")}`;

/** Decodes the code locally. Error messages never contain it. */
export function decodePairingCode(matter, input) {
    const { ManualPairingCodeCodec, QrPairingCodeCodec } = matter.types;
    const code = input.startsWith("MT:") ? input : input.replace(/[\s-]/g, "");
    if (!code) throw new UsageError("No pairing code was entered");
    let decoded;
    try {
        decoded = code.startsWith("MT:") ? QrPairingCodeCodec.decode(code)[0] : ManualPairingCodeCodec.decode(code);
    } catch {
        throw new UsageError("That is not a valid Matter pairing code (11 digits, or the text of the QR code)");
    }
    const { passcode, discriminator, shortDiscriminator } = decoded;
    // matter.js looks for *any* device in pairing mode if it is given neither discriminator, so insist on one.
    if (discriminator === undefined && shortDiscriminator === undefined) {
        throw new UsageError("The pairing code names no discriminator");
    }
    return {
        passcode,
        ...(discriminator === undefined ? { shortDiscriminator } : { longDiscriminator: discriminator }),
    };
}

/** Commissioning that touches less of a device which another ecosystem already set up. */
function commissioningFlow(matter, allowedProductId) {
    const { ControllerCommissioningFlow, CommissioningError, Read } = matter;
    const { BasicInformation, GeneralCommissioning } = matter.clusters;
    return class extends ControllerCommissioningFlow {
        constructor(...args) {
            super(...args);
            this.commissioningSteps.push({
                stepNumber: 0,
                subStepNumber: 2,
                name: "CheckDevice",
                stepLogic: () => this.#checkDevice(),
            });
        }

        async #checkDevice() {
            // Before AddNOC, so a wrong device is left without any trace of this controller
            const { vendorId, productId } = this.collectedCommissioningData;
            if (vendorId !== VENDOR_ID || productId !== allowedProductId) {
                throw new CommissioningError(
                    `This is vendor ${hex(vendorId ?? 0)} product ${hex(productId ?? 0)}, not the door opener; not paired`,
                );
            }

            // SetRegulatoryConfig is mandatory for a Thread device. Send back what Home configured instead of
            // matter.js's defaults (country "XX", indoor).
            const read = Read(
                Read.Attribute({ endpoint: 0, cluster: BasicInformation, attributes: ["location"] }),
                Read.Attribute({ endpoint: 0, cluster: GeneralCommissioning, attributes: ["regulatoryConfig"] }),
            );
            for await (const chunk of this.interaction.read(read)) {
                for await (const { kind, path, value } of chunk) {
                    if (kind !== "attr-value") continue;
                    if (path.clusterId === BasicInformation.id) this.commissioningOptions.regulatoryCountryCode = value;
                    else this.commissioningOptions.regulatoryLocation = value;
                }
            }
            return { code: 0, breadcrumb: this.lastBreadcrumb };
        }
    };
}

export async function commission(controller, code, { address, port, timeoutMs = 180_000, acceptAttestation, signal } = {}) {
    const { matter, node: server } = controller;
    const { Seconds, Millis } = matter;
    const findings = [];
    const expected = new Set(["DclServiceUnavailable", "CertificationTypeTest", "CertificationTypeProvisional"]);
    const options = {
        ...decodePairingCode(matter, code),
        vendorId: VENDOR_ID,
        productId: PRODUCT_ID,
        autoSubscribe: false,
        autoStateInitialize: false,
        commissioningFlowImpl: commissioningFlow(matter, PRODUCT_ID),
        // A development device has test certificates and this tool does not ask the DCL, so the attestation proves
        // little here. The signatures are verified all the same; anything unexpected stops the pairing.
        onAttestationFailure: found => {
            findings.push(...found);
            return acceptAttestation || found.every(({ type }) => expected.has(type));
        },
        abort: signal,
    };

    try {
        let node;
        if (address) {
            node = await server.peers.forDescriptor({ addresses: [{ type: "udp", ip: address, port }] });
            await node.commission({ ...options, timeout: Millis(timeoutMs) });
        } else {
            node = await server.peers.commission({ ...options, timeout: Seconds(Math.round(timeoutMs / 1000)) });
        }
        const { fabricIndex, nodeId } = node.peerAddress;
        return { fabricIndex: Number(fabricIndex), nodeId: String(nodeId) };
    } catch (error) {
        signal?.throwIfAborted();
        const unexpected = findings.filter(({ type }) => !expected.has(type));
        if (unexpected.length) {
            throw new CliError(
                `The device attestation failed (${unexpected.map(f => `${f.type}: ${f.message}`).join("; ")}); not paired. ` +
                    "If you know why, repeat with --accept-attestation",
                EXIT.REFUSED,
                { cause: error },
            );
        }
        const translated = translate(matter, error);
        throw new CliError(
            `Pairing failed: ${explain(translated)}`,
            translated.exitCode ?? EXIT.FAILED,
            { cause: error },
        );
    }
}

const entryToText = entry =>
    `privilege ${entry.privilege}, targets ${
        entry.targets?.map(t => `endpoint ${t.endpoint ?? "any"}, cluster ${t.cluster ?? "any"}`).join("; ") || "everything"
    }`;

/** Replaces this fabric's access control entry so that it reaches endpoint 0 only, and verifies that. */
export async function restrictAccess(controller, device, options) {
    const { AccessControlEntryPrivilege, AccessControlEntryAuthMode } = controller.matter.clusters.AccessControl;
    const acl = { acl: [0, "AccessControl", "acl"] };
    const ownIndex = await ownFabricIndex(device, options);
    const all = () => device.values(acl, { ...options, fabricFiltered: false });
    const countOthers = ({ acl }) => acl.filter(entry => Number(entry.fabricIndex) !== ownIndex).length;

    const othersBefore = countOthers(await all());
    const { rootNodeId } = controller.node.env.get(controller.matter.FabricManager).for(device.address.fabricIndex);

    // The attribute is fabric scoped: a write replaces the entries of the writing fabric only (Matter core 7.13.4)
    await device.write(
        0,
        "AccessControl",
        "acl",
        [
            {
                privilege: AccessControlEntryPrivilege.Administer,
                authMode: AccessControlEntryAuthMode.Case,
                subjects: [rootNodeId],
                targets: [{ cluster: null, endpoint: 0, deviceType: null }],
                fabricIndex: device.address.fabricIndex,
            },
        ],
        options,
    );

    const after = await all();
    const own = after.acl.filter(entry => Number(entry.fabricIndex) === ownIndex);
    const problems = [];
    const [entry] = own;
    const correct =
        own.length === 1 &&
        entry.privilege === AccessControlEntryPrivilege.Administer &&
        entry.authMode === AccessControlEntryAuthMode.Case &&
        entry.subjects?.length === 1 &&
        entry.subjects[0] === rootNodeId &&
        entry.targets?.length === 1 &&
        entry.targets[0].endpoint === 0 &&
        (entry.targets[0].cluster ?? null) === null &&
        (entry.targets[0].deviceType ?? null) === null;
    if (!correct) problems.push(`the device reports for this controller: ${own.map(entryToText).join(" | ") || "no entry"}`);
    const others = countOthers(after);
    if (others !== othersBefore) problems.push(`entries of other controllers changed from ${othersBefore} to ${others}`);

    // Proof without side effects: even reading the lock and the ring sensor must be refused now
    const probe = await device.read(
        { lock: [1, "DoorLock", "lockState"], ring: [2, "BooleanState", "stateValue"] },
        options,
    );
    for (const [name, { status }] of Object.entries(probe)) {
        if (status !== "UnsupportedAccess") {
            problems.push(`the ${name} endpoint answered a read with ${status ?? "a value"} instead of an access error`);
        }
    }
    return { problems, othersBefore, others };
}

/** Index of our fabric on the device, which differs from the local one. */
async function ownFabricIndex(device, options) {
    const { acl } = await device.values({ acl: [0, "AccessControl", "acl"] }, options);
    const indexes = new Set(acl.map(entry => Number(entry.fabricIndex)));
    if (indexes.size !== 1) throw new CliError("The device reports no access control entry for this controller");
    return [...indexes][0];
}
