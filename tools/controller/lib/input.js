import { CliError, EXIT } from "./errors.js";

/** Reads one line without echo from the terminal, or everything from standard input if that is not a terminal. */
export async function readSecret(prompt) {
    const { stdin, stderr } = process;
    if (!stdin.isTTY) {
        const chunks = [];
        for await (const chunk of stdin) chunks.push(chunk);
        return Buffer.concat(chunks).toString("utf8").trim();
    }
    stderr.write(prompt);
    stdin.setRawMode(true); // no echo
    stdin.setEncoding("utf8");
    let onData;
    try {
        return await new Promise((resolve, reject) => {
            let line = "";
            onData = text => {
                for (const char of text) {
                    if (char === "\r" || char === "\n") return resolve(line.trim());
                    if (char === "\u0003" || char === "\u0004") {
                        return reject(new CliError("Cancelled", EXIT.INTERRUPTED));
                    }
                    if (char === "\u007f") line = line.slice(0, -1);
                    else line += char;
                }
            };
            stdin.on("data", onData);
        });
    } finally {
        stdin.off("data", onData);
        stdin.setRawMode(false);
        stdin.pause(); // not destroyed: confirm() may read from it later
        stderr.write("\n");
    }
}

/** Asks a yes/no question on the terminal; returns undefined if there is none to ask on. */
export async function confirm(question) {
    if (!process.stdin.isTTY || !process.stderr.isTTY) return undefined;
    const { createInterface } = await import("node:readline/promises");
    const readline = createInterface({ input: process.stdin, output: process.stderr });
    try {
        return /^y(es)?$/i.test((await readline.question(`${question} [y/N] `)).trim());
    } finally {
        readline.close();
    }
}
