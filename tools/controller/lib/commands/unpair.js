import { Controller } from "../controller.js";
import { EXIT } from "../errors.js";
import { removeFromDevice } from "../unpair.js";

export default async function unpair({ state, options, args: [name], signal }) {
    return state.exclusive(
        async () => {
            const record = state.device(name);
            let remaining;
            await Controller.use(state, options, async controller => {
                if (options["local-only"]) {
                    try {
                        await controller.peer(record).node.delete();
                    } catch {
                        // nothing stored for it
                    }
                    remaining = state.removeDevice(name);
                } else {
                    remaining = await removeFromDevice(controller, state, name, record);
                }
            });
            if (remaining === 0) state.eraseFabric();
            if (options["local-only"]) {
                console.log(`Forgot "${name}" on this Mac.`);
                console.error(
                    'The device still trusts this controller. Remove "buzzerctl" there: Home > device > Connected Services.',
                );
            } else {
                console.log(`Removed this controller from "${name}" and deleted the local pairing.`);
            }
            if (remaining === 0) console.log("No device is left; the fabric keys were deleted.");
            return EXIT.OK;
        },
        { signal },
    );
}
