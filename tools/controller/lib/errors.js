// Exit codes, documented in README.md. Scripts rely on them.
export const EXIT = {
    OK: 0,
    FAILED: 1,
    USAGE: 2,
    UNREACHABLE: 3,
    REFUSED: 4,
    LOCKED: 5,
    NOT_RESTRICTED: 6,
    UPDATE_UNCONFIRMED: 7,
    NO_LOGS: 8,
    INTERRUPTED: 130,
};

/** An expected failure: printed as one message, without a stack trace. */
export class CliError extends Error {
    constructor(message, exitCode = EXIT.FAILED, options) {
        super(message, options);
        this.exitCode = exitCode;
    }
}

export class UsageError extends CliError {
    constructor(message) {
        super(message, EXIT.USAGE);
    }
}

/** All messages of an error and its causes, for a readable one-line explanation. */
export function explain(error) {
    const parts = [];
    for (let e = error; e && parts.length < 4; e = e.cause) {
        const text = String(e.message ?? e).trim();
        if (text && !parts.some(part => part.includes(text))) parts.push(text);
    }
    return parts.join(" / ");
}
