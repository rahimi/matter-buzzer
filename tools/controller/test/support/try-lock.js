// Sends lock and unlock with the identity of buzzerctl, which itself cannot do that, and prints the answers of the
// simulated device. Only for the tests: refuses to run outside the loopback sandbox.
import { Controller } from "../../lib/controller.js";
import { State } from "../../lib/state.js";

if (process.env.BUZZERCTL_LOOPBACK_ONLY !== "1" || !process.env.BUZZERCTL_HOME) {
    console.error("Only for the simulated device");
    process.exit(2);
}
process.umask(0o077);
const state = new State();
const answers = await state.exclusive(() =>
    Controller.use(state, {}, async controller => {
        const { ClientInteraction, PeerSet, Invoke, InvokeResult, clusters, types } = controller.matter;
        const { node, address } = controller.peer(state.device(process.argv[2]));
        const interaction = new ClientInteraction({
            environment: node.env,
            exchangeProvider: node.env.get(PeerSet).for(address).exchangeProvider,
        });
        const answers = {};
        for (const command of ["lockDoor", "unlockDoor"]) {
            const request = Invoke.ConcreteCommandRequest({
                endpoint: 1,
                cluster: clusters.DoorLock,
                command,
                fields: {},
            });
            try {
                await InvokeResult.responseOfSingleCommand(
                    interaction.invoke(Invoke({ commands: [request], timed: true })),
                );
                answers[command] = "Success";
            } catch (error) {
                const status = types.StatusResponseError.of(error);
                answers[command] = status ? types.Status[status.code] : String(error);
            }
        }
        return answers;
    }),
);
console.log(JSON.stringify(answers));
process.exit(0);
