import { Controller } from "../controller.js";
import { formatStatus, readStatus } from "../status.js";

export default async function status({ state, options, args: [name], signal }) {
    const record = state.device(name);
    const result = await state.exclusive(
        () =>
            Controller.use(state, options, controller =>
                readStatus(controller.peer(record), controller.matter.clusters, { signal }),
            ),
        { signal },
    );
    if (options.json) {
        console.log(JSON.stringify({ name, time: new Date().toISOString(), ...result }, undefined, 2));
    } else {
        console.log(formatStatus(name, result));
    }
}
