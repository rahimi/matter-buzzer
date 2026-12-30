import { Controller, PRODUCT_ID, VENDOR_ID } from "../controller.js";
import { CliError, EXIT, UsageError, explain } from "../errors.js";
import { confirm, readSecret } from "../input.js";
import { commission, restrictAccess } from "../pair.js";
import { checkName } from "../state.js";
import { removeFromDevice } from "../unpair.js";
import { isIPv6 } from "node:net";
import { numberOption } from "../cli.js";

export default async function pair({ state, options, args: [name], signal }) {
    checkName(name);
    if (Object.hasOwn(state.devices(), name)) throw new UsageError(`"${name}" is already paired`);
    if (options.address && !isIPv6(options.address)) throw new UsageError("--address must be an IPv6 address");
    const port = numberOption(options.port, "port", { min: 1, integer: true });

    const code = await readSecret("Pairing code from Home (not shown): ");
    return state.exclusive(
        () =>
            Controller.use(state, options, async controller => {
                console.error("Pairing, this can take a minute with a sleepy device ...");
                const { fabricIndex, nodeId } = await commission(controller, code, {
                    address: options.address,
                    port,
                    acceptAttestation: options["accept-attestation"],
                    signal,
                });
                const record = {
                    fabricIndex,
                    nodeId,
                    vendorId: VENDOR_ID,
                    productId: PRODUCT_ID,
                    pairedAt: new Date().toISOString(),
                    restricted: false,
                };
                state.saveDevice(name, record); // first of all, so that `unpair` works whatever happens next

                const device = controller.peer(record);
                let problems;
                try {
                    const result = await restrictAccess(controller, device, { signal });
                    problems = result.problems;
                    if (!problems.length) {
                        state.saveDevice(name, { ...record, restricted: true });
                        console.log(`Paired "${name}".`);
                        console.log(
                            "Access of this controller: Administer on endpoint 0 only. The lock (endpoint 1) and the ring " +
                                "sensor (endpoint 2) refuse it, verified by reading both.",
                        );
                        console.log(`Access entries of other controllers: ${result.others}, unchanged.`);
                        return EXIT.OK;
                    }
                } catch (error) {
                    problems = [explain(signal.aborted ? signal.reason : error)];
                }

                console.error(`WARNING: "${name}" is paired, but its access is NOT restricted to maintenance:`);
                for (const problem of problems) console.error(`  - ${problem}`);
                const remove =
                    options["remove-if-unrestricted"] ||
                    (!signal.aborted && (await confirm("Remove this pairing from the device again?")));
                if (!remove) {
                    throw new CliError(
                        `This controller may be able to operate the lock. Remove it with: buzzerctl unpair ${name}`,
                        EXIT.NOT_RESTRICTED,
                    );
                }
                await removeFromDevice(controller, state, name, record);
                throw new CliError("The pairing was removed again", EXIT.NOT_RESTRICTED);
            }),
        { signal },
    );
}
