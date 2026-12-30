import { setTimeout as sleep } from "node:timers/promises";

/**
 * Ends a transfer that is still running and tells the device. Without that it would wait for minutes for the next block
 * and refuse a new transfer meanwhile.
 */
export async function cancelTransfer(bdx, peer, scope, registration) {
    const session = bdx.sessionFor(peer, scope);
    const closed = session && new Promise(resolve => session.closed.once(resolve));
    registration?.release(); // cancels the session of this registration
    if (closed) await Promise.race([closed, sleep(5000, undefined, { ref: false })]);
}
