// Writes a Matter OTA image with random payload, for tests.
import { writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";

export async function makeImage(
    file,
    { vendorId = 0xfff1, productId = 0x8006, version = 2, versionString = `${version}.0.0`, size = 60_000, ...more } = {},
) {
    const { OtaImageWriter } = await import("@matter/main/protocol");
    const { Crypto, Environment, Bytes } = await import("@matter/main");
    const { image } = await OtaImageWriter.create(Environment.default.get(Crypto), {
        vendorId,
        productId,
        softwareVersion: version,
        softwareVersionString: versionString,
        payload: randomBytes(size),
        ...more,
    });
    writeFileSync(file, Bytes.of(image));
    return file;
}
