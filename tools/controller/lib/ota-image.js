import { readFileSync, statSync } from "node:fs";
import { PRODUCT_ID, VENDOR_ID } from "./controller.js";
import { CliError, EXIT, UsageError } from "./errors.js";

const MAX_IMAGE_BYTES = 32 * 1024 * 1024; // far more than the flash of the device
const hex = id => `0x${id.toString(16).toUpperCase().padStart(4, "0")}`;

/** Reads the image into memory, so that what was checked is exactly what is served later. */
export async function loadImage(matter, path) {
    let bytes;
    try {
        const { size } = statSync(path);
        if (size > MAX_IMAGE_BYTES) throw new CliError(`${path} is too large for a firmware image`, EXIT.REFUSED);
        bytes = readFileSync(path);
    } catch (error) {
        if (error instanceof CliError) throw error;
        throw new UsageError(`Cannot read ${path}: ${error.message}`);
    }
    try {
        // Parses the header and compares the total size and the digest of the payload
        const { OtaImageReader, Crypto, Environment } = matter;
        const reader = new Blob([bytes]).stream().getReader();
        const header = await OtaImageReader.file(reader, Environment.default.get(Crypto), bytes.length, {
            calculateFullChecksum: false,
        });
        return { path, bytes, header };
    } catch (cause) {
        throw new CliError(`${path} is not an intact Matter OTA image: ${cause.message}`, EXIT.REFUSED, { cause });
    }
}

export function describeImage({ path, bytes, header }) {
    const { minApplicableSoftwareVersion: min, maxApplicableSoftwareVersion: max } = header;
    const lines = [
        `Image     ${path}`,
        `Vendor    ${hex(header.vendorId)}, product ${hex(header.productId)}`,
        `Version   ${header.softwareVersionString} (${header.softwareVersion})`,
        `Size      ${bytes.length} bytes, payload ${header.payloadSize}, digest correct`,
    ];
    if (min !== undefined || max !== undefined) lines.push(`Applies   to versions ${min ?? 0} to ${max ?? "any"}`);
    return lines.join("\n");
}

export function checkProduct({ header }) {
    if (header.vendorId !== VENDOR_ID || header.productId !== PRODUCT_ID) {
        throw new CliError(
            `Refused: the image is for vendor ${hex(header.vendorId)} product ${hex(header.productId)}, ` +
                `the door opener is ${hex(VENDOR_ID)} / ${hex(PRODUCT_ID)}`,
            EXIT.REFUSED,
        );
    }
}

export function checkVersion({ header }, current) {
    const { softwareVersion: offered, minApplicableSoftwareVersion: min, maxApplicableSoftwareVersion: max } = header;
    if (offered <= current) {
        throw new CliError(
            offered === current
                ? `Refused: the device already runs version ${current}`
                : `Refused: version ${offered} is older than version ${current} on the device`,
            EXIT.REFUSED,
        );
    }
    if ((min !== undefined && current < min) || (max !== undefined && current > max)) {
        throw new CliError(
            `Refused: the image applies to versions ${min ?? 0} to ${max ?? "any"}, the device runs ${current}`,
            EXIT.REFUSED,
        );
    }
}
