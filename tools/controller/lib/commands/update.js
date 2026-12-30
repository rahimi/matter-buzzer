import { setTimeout as sleep } from "node:timers/promises";
import { numberOption } from "../cli.js";
import { Controller, PRODUCT_ID, VENDOR_ID } from "../controller.js";
import { CliError, EXIT, explain } from "../errors.js";
import { loadMatter } from "../matter.js";
import { checkProduct, checkVersion, describeImage, loadImage } from "../ota-image.js";
import { PROVIDER_ENDPOINT, createProvider } from "../ota-provider.js";
import { isUnreachable } from "../status.js";
import { scaled } from "../timing.js";

const REANNOUNCE_MS = scaled(30_000);
const STALL_MS = scaled(2 * 60_000); // longer than all retransmissions of a block: the transfer is dead
const REBOOT_FIRST_LOOK_MS = scaled(15_000);
const REBOOT_POLL_MS = scaled(15_000);
const REBOOT_LIMIT_MS = scaled(10 * 60_000);
const LOW_BATTERY_PERCENT = 30;

export default async function update({ state, options, args: [name, path], signal }) {
    const record = state.device(name);
    const limitMinutes = numberOption(options.timeout, "timeout", { min: 1 });
    const matter = await loadMatter(state, options);

    const image = await loadImage(matter, path);
    console.log(describeImage(image));
    checkProduct(image);

    const provider = createProvider(matter);
    return state.exclusive(
        () =>
            Controller.use(state, { ...options, parts: [provider.part] }, controller =>
                new Update(controller, record, image, provider, { name, limitMinutes, signal }).run(options.check),
            ),
        { signal },
    );
}

class Update {
    constructor(controller, record, image, provider, { name, limitMinutes, signal }) {
        this.controller = controller;
        this.device = controller.peer(record);
        this.image = image;
        this.provider = provider;
        this.name = name;
        this.signal = signal;
        this.limitMinutes = limitMinutes;
        this.deadline = Date.now() + limitMinutes * 60_000;
        this.target = image.header.softwareVersion;
        this.progress = new Progress(image.bytes.length);
        this.phase = "announcing";
        this.lastActivity = Date.now();
    }

    async run(checkOnly) {
        await this.#checkDevice();
        if (checkOnly) {
            console.log("The image fits this device. Nothing was changed.");
            return EXIT.OK;
        }

        const withdraw = await this.provider.offer(this.controller, this.device.address, this.image, (event, detail) =>
            this.#on(event, detail),
        );
        try {
            await this.#setProviderEntry(true);
            if ((await this.#serve()) !== "installed") await this.#confirmNewVersion();
            console.log(`Update complete: "${this.name}" runs version ${this.target}.`);
            return EXIT.OK;
        } finally {
            this.progress.end();
            if (this.signal.aborted) console.error("Withdrawing the offer from the device; Ctrl-C again to skip that");
            await withdraw();
            await this.#setProviderEntry(false);
        }
    }

    async #checkDevice() {
        const { device } = this;
        const read = await device.read(
            {
                vendorId: [0, "BasicInformation", "vendorId"],
                productId: [0, "BasicInformation", "productId"],
                version: [0, "BasicInformation", "softwareVersion"],
                versionString: [0, "BasicInformation", "softwareVersionString"],
                rebootCount: [0, "GeneralDiagnostics", "rebootCount"],
                battery: [0, "PowerSource", "batPercentRemaining"],
                possible: [0, "OtaSoftwareUpdateRequestor", "updatePossible"],
            },
            { signal: this.signal },
        );
        const { vendorId, productId, version, versionString, rebootCount, battery, possible } = read;
        if (version.value === undefined) throw new CliError("The device does not report its software version");
        console.log(`Device    runs ${versionString.value} (${version.value})`);
        if (vendorId.value !== VENDOR_ID || productId.value !== PRODUCT_ID) {
            throw new CliError("Refused: the device reports a different vendor or product than the image", EXIT.REFUSED);
        }
        checkVersion(this.image, version.value);
        if (possible.status !== undefined) {
            throw new CliError(
                "The firmware on the device cannot update itself (no OTA requestor); install one that can by cable first",
                EXIT.REFUSED,
            );
        }
        if (!possible.value) throw new CliError("The device reports that an update is not possible now", EXIT.REFUSED);
        if (battery.value != null && battery.value / 2 < LOW_BATTERY_PERCENT) {
            console.error(`WARNING: the battery is at ${battery.value / 2} %; charge it before a long transfer`);
        }
        this.previous = { version: version.value, rebootCount: rebootCount.value };
    }

    /** Our entry in the list of update providers. The announcement alone is enough for a device, so failing is fine. */
    async #setProviderEntry(present) {
        const { address } = this.device;
        const { rootNodeId } = this.controller.node.env
            .get(this.controller.matter.FabricManager)
            .for(address.fabricIndex);
        const entries = present
            ? [{ providerNodeId: rootNodeId, endpoint: PROVIDER_ENDPOINT, fabricIndex: address.fabricIndex }]
            : [];
        try {
            // Fabric scoped: this neither shows nor changes the entries of other controllers. When cleaning up do not
            // use the signal, it may be the reason why we are here.
            const options = present ? { signal: this.signal } : { timeoutMs: 20_000 };
            await this.device.write(0, "OtaSoftwareUpdateRequestor", "defaultOtaProviders", entries, options);
        } catch (error) {
            if (present) this.signal.throwIfAborted();
            const what = present ? "not registered as update provider" : "still registered as update provider (harmless)";
            console.error(`Note: this Mac is ${what} on the device: ${explain(error)}`);
        }
    }

    #on(event, detail) {
        this.lastActivity = Date.now();
        switch (event) {
            case "query":
                if (detail.softwareVersion >= this.target) break; // already updated, it asks on every start
                this.phase = "downloading";
                this.progress.message("The device asks for the image");
                break;
            case "download":
                this.phase = "downloading";
                this.progress.start();
                break;
            case "progress":
                this.phase = "downloading";
                this.progress.show(detail.sent);
                break;
            case "downloaded":
                this.phase = "downloaded";
                this.progress.message("Transfer complete, the device checks the image");
                break;
            case "broken":
                if (this.phase === "downloading") {
                    this.phase = "announcing";
                    this.progress.message("The transfer broke off; the device has to start over");
                }
                break;
            case "unsupported":
                this.failure = new CliError("The device does not support the transfer protocol (BDX)", EXIT.REFUSED);
                break;
            case "apply":
                this.phase = "applying";
                this.progress.message("The device installs the image and restarts");
                break;
            case "applied":
                this.phase = "applied";
                break;
        }
        this.wake?.();
    }

    /** Resolves after `ms` or at the next event. */
    async #pause(ms) {
        const waiting = new AbortController();
        this.wake = () => waiting.abort();
        await sleep(Math.max(0, ms), undefined, { signal: AbortSignal.any([waiting.signal, this.signal]) }).catch(() => {});
        this.wake = undefined;
        this.signal.throwIfAborted();
        if (this.failure) throw this.failure;
    }

    /** Announces the image and serves it until the device installs it. */
    async #serve() {
        let nextAnnouncement = 0;
        let announcements = 0;
        while (this.phase !== "applying" && this.phase !== "applied") {
            if (Date.now() > this.deadline) {
                throw new CliError(
                    `The device did not finish the download within ${this.limitMinutes} min; run the command again`,
                    EXIT.UPDATE_UNCONFIRMED,
                );
            }
            if (this.phase !== "announcing") {
                if (Date.now() - this.lastActivity > STALL_MS) {
                    this.progress.message("Nothing heard from the device for a while; announcing the image again");
                    this.phase = "announcing";
                    nextAnnouncement = 0;
                    await this.device.dropSession(); // the device lost it if it restarted
                }
                await this.#pause(1000);
                continue;
            }
            if (Date.now() < nextAnnouncement) {
                await this.#pause(nextAnnouncement - Date.now());
                continue;
            }

            nextAnnouncement = Date.now() + REANNOUNCE_MS;
            try {
                // A device that is still busy with an interrupted download ignores announcements until it gave up. Or it
                // finished on its own meanwhile.
                if (announcements++ > 0 && (await this.#lookAtDevice()) === this.target) return "installed";
                if (this.phase === "announcing") await this.#announce();
            } catch (error) {
                this.signal.throwIfAborted();
                if (!isUnreachable(error)) throw error;
                this.progress.message(`${explain(error)}; trying again`);
                await this.device.dropSession();
            }
        }
    }

    async #lookAtDevice() {
        const { UpdateState } = this.controller.matter.clusters.OtaSoftwareUpdateRequestor;
        const read = await this.device.read(
            {
                version: [0, "BasicInformation", "softwareVersion"],
                state: [0, "OtaSoftwareUpdateRequestor", "updateState"],
            },
            { signal: this.signal },
        );
        if (read.version.value !== this.target) {
            this.progress.message(`The device did not start yet, its update state is ${UpdateState[read.state.value]}`);
        }
        return read.version.value;
    }

    async #announce() {
        const { controller, device } = this;
        const { AnnouncementReason } = controller.matter.clusters.OtaSoftwareUpdateRequestor;
        const { rootNodeId } = controller.node.env.get(controller.matter.FabricManager).for(device.address.fabricIndex);
        await device.invoke(
            "OtaSoftwareUpdateRequestor",
            "announceOtaProvider",
            {
                providerNodeId: rootNodeId,
                vendorId: VENDOR_ID,
                announcementReason: AnnouncementReason.UrgentUpdateAvailable, // query at once instead of within minutes
                endpoint: PROVIDER_ENDPOINT,
            },
            { signal: this.signal },
        );
        if (this.phase === "announcing") this.progress.message("Announced the image, waiting for the device");
    }

    async #confirmNewVersion() {
        const deadline = Date.now() + REBOOT_LIMIT_MS;
        let restartedWithOldVersion = 0;
        // A device reports by itself that it applied an update, which ends each pause early
        const pause = ms => this.#pause(this.phase === "applied" ? Math.min(ms, 1000) : ms);
        await pause(REBOOT_FIRST_LOOK_MS);
        for (;;) {
            try {
                await this.device.dropSession(); // the device forgot it when it restarted
                const { version, rebootCount } = await this.device.read(
                    {
                        version: [0, "BasicInformation", "softwareVersion"],
                        rebootCount: [0, "GeneralDiagnostics", "rebootCount"],
                    },
                    { signal: this.signal, timeoutMs: scaled(45_000) },
                );
                if (version.value === this.target) return;
                const restarted = rebootCount.value !== undefined && rebootCount.value !== this.previous.rebootCount;
                if (restarted && ++restartedWithOldVersion >= 2) {
                    throw new CliError(
                        `The device restarted but still runs version ${version.value}: its bootloader refused or ` +
                            "reverted the image",
                        EXIT.UPDATE_UNCONFIRMED,
                    );
                }
            } catch (error) {
                this.signal.throwIfAborted();
                if (!isUnreachable(error)) throw error;
            }
            if (Date.now() > deadline) {
                throw new CliError(
                    `The device took the image but did not come back with version ${this.target}; check it with ` +
                        `buzzerctl status ${this.name}`,
                    EXIT.UPDATE_UNCONFIRMED,
                );
            }
            await pause(REBOOT_POLL_MS);
        }
    }
}

/** Progress on standard error: one line that is rewritten on a terminal, one line per 10 % otherwise. */
class Progress {
    #open = false;
    #shown = -1;

    constructor(total) {
        this.total = total;
    }

    start() {
        this.started = Date.now();
        this.#shown = -1;
    }

    show(sent) {
        const percent = Math.floor((100 * sent) / this.total);
        const step = process.stderr.isTTY ? 1 : 10;
        if (Math.floor(percent / step) === this.#shown) return;
        this.#shown = Math.floor(percent / step);
        const seconds = (Date.now() - this.started) / 1000;
        const rate = seconds > 1 ? `, ${(sent / 1024 / seconds).toFixed(1)} KiB/s` : "";
        const text = `Sending ${percent} % (${sent} of ${this.total} bytes${rate})`;
        if (process.stderr.isTTY) {
            process.stderr.write(`\r${text.padEnd(70)}`);
            this.#open = true;
        } else {
            console.error(text);
        }
    }

    message(text) {
        this.end();
        console.error(text);
    }

    end() {
        if (this.#open) process.stderr.write("\n");
        this.#open = false;
    }
}
