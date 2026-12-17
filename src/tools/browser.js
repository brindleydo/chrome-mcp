import { z } from "zod";
import { config } from "../config.js";
import { readFlags, writeFlags } from "../browser.js";
import { optTabId, tabId, text } from "./common.js";

export function register(tool, bm) {
	tool("browser_status", "Chrome state: running, version, profile and download folders, launch flags, cursor settings, network rules and open tabs.", {}, async () => {
		const running = !!bm.browser?.connected;
		const info = {
			running,
			chromePath: config.chromePath,
			userDataDir: config.userDataDir,
			downloadDir: config.downloadDir,
			debugPort: config.debugPort,
			flags: readFlags(),
			dialogPolicy: bm.dialogPolicy,
			cursor: bm.cursorSettings,
			networkRules: bm.rules.length,
		};
		if (running) {
			info.version = await bm.browser.version();
			info.userAgent = await bm.browser.userAgent();
			info.tabs = await bm.listTabs();
		}
		return text(info);
	});

	tool("browser_launch", "Start Chrome, or reconnect if it already runs on the debug port.", {
		headless: z.boolean().optional().describe("Run without a window. Only applies when Chrome is not running yet."),
	}, async ({ headless }) => {
		const b = await bm.ensure({ headless: headless ?? config.headless });
		return text({ version: await b.version(), tabs: await bm.listTabs() });
	});

	tool("browser_close", "Quit Chrome. The profile (cookies, logins) stays in chrome-data.", {}, async () => {
		return text((await bm.closeBrowser()) ? "Chrome closed." : "Chrome was not running.");
	});

	tool("browser_relaunch", "Quit and restart Chrome, applying saved flags. Tabs are restored from the last session by default.", {
		headless: z.boolean().optional(),
		restoreTabs: z.boolean().optional().describe("Default true"),
	}, async ({ headless, restoreTabs = true }) => {
		const b = await bm.relaunch({ headless, restore: restoreTabs });
		return text({ version: await b.version(), flags: readFlags(), tabs: await bm.listTabs() });
	});

	tool("browser_flags", "Read or change Chrome launch flags, saved in flags.json and applied on the next (re)launch. Covers command-line switches, --enable/--disable-features and chrome://flags experiments.", {
		args: z.array(z.string()).optional().describe("Command-line switches, e.g. [\"--force-dark-mode\", \"--lang=vi\"]. Replaces the list."),
		enableFeatures: z.array(z.string()).optional().describe("Feature names for --enable-features. Replaces the list."),
		disableFeatures: z.array(z.string()).optional().describe("Feature names for --disable-features. Replaces the list."),
		labs: z.array(z.string()).nullable().optional().describe("chrome://flags entries, e.g. [\"smooth-scrolling@2\", \"enable-parallel-downloading@1\"] (@1 enabled, @2 disabled for most flags). null leaves chrome://flags untouched."),
		reset: z.boolean().optional().describe("Clear all saved flags"),
		apply: z.boolean().optional().describe("Relaunch Chrome now so the change takes effect"),
	}, async ({ args, enableFeatures, disableFeatures, labs, reset, apply }) => {
		let flags = reset ? { args: [], enableFeatures: [], disableFeatures: [], labs: [] } : readFlags();
		if (args) flags.args = args;
		if (enableFeatures) flags.enableFeatures = enableFeatures;
		if (disableFeatures) flags.disableFeatures = disableFeatures;
		if (labs !== undefined) flags.labs = labs;
		const changed = reset || args || enableFeatures || disableFeatures || labs !== undefined;
		if (changed) writeFlags(flags);
		if (apply) await bm.relaunch({ restore: true });
		return text({ flags, applied: !!apply, note: changed && !apply ? "Saved. Call browser_relaunch (or pass apply:true) to use them." : undefined });
	});

	tool("window", "Get or change the browser window holding a tab: size, position, minimize, maximize, fullscreen. (tab_new newWindow opens a window.)", {
		action: z.enum(["get", "set", "minimize", "maximize", "fullscreen", "normal"]),
		left: z.number().int().optional(),
		top: z.number().int().optional(),
		width: z.number().int().optional(),
		height: z.number().int().optional(),
		tabId,
	}, async ({ action, left, top, width, height, tabId }) => {
		const page = await bm.page(tabId);
		const session = await bm.cdp(page);
		const { windowId, bounds } = await session.send("Browser.getWindowForTarget");
		if (action === "get") return text({ windowId, ...bounds });
		const states = { minimize: "minimized", maximize: "maximized", fullscreen: "fullscreen", normal: "normal" };
		if (states[action]) {
			if (bounds.windowState !== "normal" && action !== "normal") await session.send("Browser.setWindowBounds", { windowId, bounds: { windowState: "normal" } });
			await session.send("Browser.setWindowBounds", { windowId, bounds: { windowState: states[action] } });
		} else {
			if (bounds.windowState !== "normal") await session.send("Browser.setWindowBounds", { windowId, bounds: { windowState: "normal" } });
			const b = Object.fromEntries(Object.entries({ left, top, width, height }).filter(([, v]) => v != null));
			await session.send("Browser.setWindowBounds", { windowId, bounds: b });
		}
		return text({ windowId, ...(await session.send("Browser.getWindowForTarget")).bounds });
	});

	tool("permissions", "Grant site permissions without prompts (geolocation, notifications, camera, microphone, clipboard-read, clipboard-write, midi, idle-detection, …) or reset all overrides.", {
		action: z.enum(["grant", "reset"]),
		origin: z.string().optional().describe("Default: origin of the tab"),
		permissions: z.array(z.string()).optional(),
		tabId: optTabId,
	}, async ({ action, origin, permissions = [], tabId }) => {
		const browser = await bm.ensure();
		const ctx = browser.defaultBrowserContext();
		if (action === "reset") {
			await ctx.clearPermissionOverrides();
			return text("Permission overrides cleared.");
		}
		const o = origin ?? new URL((await bm.page(tabId)).url()).origin;
		await ctx.overridePermissions(o, permissions);
		return text(`Granted ${permissions.join(", ")} to ${o}.`);
	});
}
