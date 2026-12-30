// Preloaded into every process the tests start (NODE_OPTIONS=--import). Blocks and records anything that would leave
// this Mac: a test must never reach a real device, the DCL or any other service.
import dgram from "node:dgram";
import { appendFileSync } from "node:fs";
import net from "node:net";

const violation = text => {
    if (process.env.GUARD_LOG) appendFileSync(process.env.GUARD_LOG, `${process.pid} ${text}\n`);
    return new Error(`Blocked by the test guard: ${text}`);
};
const isLoopback = address => address === "::1" || /^127\./.test(address) || /^fe80::1%lo0$/i.test(address);
const isMulticast = address => /^ff/i.test(address) || /^2(2[4-9]|3\d)\./.test(address);

const onLoopback = new WeakSet();
const { send, setMulticastInterface } = dgram.Socket.prototype;
dgram.Socket.prototype.setMulticastInterface = function (name) {
    if (name === "127.0.0.1" || name === "::%lo0") onLoopback.add(this);
    else onLoopback.delete(this);
    return setMulticastInterface.call(this, name);
};
dgram.Socket.prototype.send = function (...args) {
    const address = args.find((arg, index) => index > 0 && typeof arg === "string") ?? "unknown";
    if (!isLoopback(address) && !(isMulticast(address) && onLoopback.has(this))) {
        const error = violation(`UDP to ${address}`);
        const callback = args.at(-1);
        if (typeof callback === "function") return void callback(error);
        throw error;
    }
    return send.apply(this, args);
};
net.Socket.prototype.connect = function (...args) {
    throw violation(`TCP to ${JSON.stringify(args[0]?.[0] ?? args[0])}`);
};
globalThis.fetch = async url => {
    throw violation(`fetch ${url}`);
};
