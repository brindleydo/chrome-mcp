import path from "node:path";
import { config } from "./config.js";

/**
 * Real Chrome tab groups through the bundled extension (extension/). Chrome has no
 * DevTools command for tab groups, so the extension is loaded with Extensions.loadUnpacked
 * (needs --enable-unsafe-extension-debugging at launch) and its service worker is driven
 * with worker.evaluate. When that is unavailable, groups stay logical only.
 */
export class GroupBridge {
	constructor(bm) {
		this.bm = bm;
		this.extId = null;
		this.error = null;
		this.browser = null;
	}

	get available() {
		return !this.error;
	}

	async #worker() {
		const browser = await this.bm.ensure();
		if (this.browser !== browser) {
			this.browser = browser;
			this.extId = null;
			this.error = null;
		}
		if (this.error) return null;
		const session = await this.bm.browserCdp();
		if (!this.extId) {
			try {
				const { extensions } = await session.send("Extensions.getExtensions");
				const want = path.resolve(config.extensionDir).toLowerCase();
				this.extId = extensions.find((e) => path.resolve(e.path ?? "").toLowerCase() === want)?.id ?? null;
				if (!this.extId) this.extId = (await session.send("Extensions.loadUnpacked", { path: path.resolve(config.extensionDir) })).id;
			} catch (e) {
				this.error = `Chrome tab groups are off (${e.message}). browser_relaunch turns them on.`;
				return null;
			}
		}
		const match = (t) => t.type() === "service_worker" && t.url().startsWith(`chrome-extension://${this.extId}/`);
		let target = browser.targets().find(match);
		if (!target) {
			// Reloading the unpacked extension wakes its worker.
			await session.send("Extensions.loadUnpacked", { path: path.resolve(config.extensionDir) }).catch(() => {});
			target = await browser.waitForTarget(match, { timeout: 5000 }).catch(() => null);
		}
		return target ? await target.worker() : null;
	}

	async call(name, ...args) {
		try {
			const worker = await this.#worker();
			if (!worker) return null;
			return await worker.evaluate((n, a) => self.mcp[n](...a), name, args);
		} catch (e) {
			return null;
		}
	}
}
