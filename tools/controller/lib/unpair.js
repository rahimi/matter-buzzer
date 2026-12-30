import { translate } from "./controller.js";
import { CliError, EXIT, explain } from "./errors.js";

/** Removes our fabric from the device and, once that is confirmed, the local record. Needs an open controller. */
export async function removeFromDevice(controller, state, name, record) {
    const device = controller.peer(record);
    try {
        // Reads our own fabric index from the device and sends RemoveFabric for exactly that index
        await device.node.decommission();
    } catch (error) {
        const translated = translate(controller.matter, error);
        throw new CliError(
            `"${name}" was not removed: ${explain(translated)}. ` +
                "Try again when the device is reachable, or remove this controller in Home and use --local-only",
            translated.exitCode ?? EXIT.FAILED,
            { cause: error },
        );
    }
    return state.removeDevice(name);
}
