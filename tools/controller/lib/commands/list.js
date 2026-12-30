export default async function list({ state, options }) {
    const devices = Object.entries(state.devices()).map(([name, device]) => ({ name, ...device }));
    if (options.json) {
        console.log(JSON.stringify(devices, undefined, 2));
    } else if (!devices.length) {
        console.log("No devices are paired.");
    } else {
        for (const { name, pairedAt, restricted, nodeId } of devices) {
            const access = restricted ? "endpoint 0 only" : "NOT RESTRICTED";
            console.log(`${name.padEnd(20)} node ${nodeId.padEnd(6)} access: ${access.padEnd(16)} paired ${pairedAt}`);
        }
    }
}
