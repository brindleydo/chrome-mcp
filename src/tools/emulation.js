import { z } from "zod";
import { KnownDevices } from "puppeteer-core";
import { tabId, text } from "./common.js";

export function register(tool, bm) {
	tool("emulate", "Emulate devices and environments in a tab: device presets (iPhone, Pixel, iPad…), viewport/DPR/touch, user agent, dark/light mode, reduced motion, print media, timezone, locale, geolocation, CPU slowdown, vision deficiencies, idle state. reset clears everything.", {
		device: z.string().optional().describe("Preset name, e.g. \"iPhone 15 Pro\", \"Pixel 7\", \"iPad Pro 11\". listDevices shows all."),
		listDevices: z.boolean().optional(),
		width: z.number().int().optional(),
		height: z.number().int().optional(),
		deviceScaleFactor: z.number().optional(),
		mobile: z.boolean().optional(),
		touch: z.boolean().optional(),
		userAgent: z.string().optional(),
		colorScheme: z.enum(["light", "dark", "no-preference"]).optional(),
		reducedMotion: z.enum(["reduce", "no-preference"]).optional(),
		forcedColors: z.enum(["active", "none"]).optional(),
		mediaType: z.enum(["screen", "print"]).optional(),
		timezone: z.string().optional().describe("IANA id, e.g. Asia/Ho_Chi_Minh"),
		locale: z.string().optional().describe("e.g. vi-VN"),
		geolocation: z.object({ latitude: z.number(), longitude: z.number(), accuracy: z.number().optional() }).optional(),
		cpuThrottle: z.number().min(1).optional().describe("Slowdown factor, 1 = none"),
		visionDeficiency: z.enum(["none", "blurredVision", "reducedContrast", "achromatopsia", "deuteranopia", "protanopia", "tritanopia"]).optional(),
		idle: z.enum(["active", "idle", "locked"]).optional(),
		reset: z.boolean().optional(),
		tabId,
	}, async (a) => {
		if (a.listDevices) return text(Object.keys(KnownDevices).filter((k) => !k.endsWith("landscape")).join(", "));
		const page = await bm.page(a.tabId);
		const s = await bm.cdp(page);
		const done = [];
		if (a.reset) {
			await page.setViewport(null);
			await page.emulateMediaType();
			await page.emulateMediaFeatures();
			await page.emulateTimezone();
			await page.emulateCPUThrottling(null);
			await page.emulateVisionDeficiency("none");
			await page.emulateIdleState(null);
			await s.send("Emulation.setLocaleOverride", {}).catch(() => {});
			await s.send("Emulation.setUserAgentOverride", { userAgent: await bm.browser.userAgent() }).catch(() => {});
			await s.send("Emulation.setTouchEmulationEnabled", { enabled: false }).catch(() => {});
			await page.setGeolocation(null).catch(() => {});
			done.push("reset");
		}
		if (a.device) {
			const d = KnownDevices[a.device];
			if (!d) throw new Error(`Unknown device "${a.device}". Use listDevices.`);
			await page.emulate(d);
			done.push(`device ${a.device}`);
		}
		if (a.width && a.height) {
			const mobile = a.mobile ?? false;
			await page.setViewport({ width: a.width, height: a.height, deviceScaleFactor: a.deviceScaleFactor ?? 1, isMobile: mobile, hasTouch: a.touch ?? mobile });
			done.push(`viewport ${a.width}x${a.height}`);
		} else if (a.touch != null) {
			await s.send("Emulation.setTouchEmulationEnabled", { enabled: a.touch, maxTouchPoints: 5 });
			done.push(`touch ${a.touch}`);
		}
		if (a.userAgent) {
			await page.setUserAgent(a.userAgent);
			done.push("user agent");
		}
		const features = [];
		if (a.colorScheme) features.push({ name: "prefers-color-scheme", value: a.colorScheme });
		if (a.reducedMotion) features.push({ name: "prefers-reduced-motion", value: a.reducedMotion });
		if (a.forcedColors) features.push({ name: "forced-colors", value: a.forcedColors });
		if (features.length) {
			await page.emulateMediaFeatures(features);
			done.push(features.map((f) => `${f.name}: ${f.value}`).join(", "));
		}
		if (a.mediaType) {
			await page.emulateMediaType(a.mediaType);
			done.push(`media ${a.mediaType}`);
		}
		if (a.timezone) {
			await page.emulateTimezone(a.timezone);
			done.push(`timezone ${a.timezone}`);
		}
		if (a.locale) {
			await s.send("Emulation.setLocaleOverride", { locale: a.locale });
			await page.setExtraHTTPHeaders({ "Accept-Language": a.locale });
			done.push(`locale ${a.locale}`);
		}
		if (a.geolocation) {
			const origin = new URL(page.url()).origin;
			if (origin.startsWith("http")) await bm.browser.defaultBrowserContext().overridePermissions(origin, ["geolocation"]);
			await page.setGeolocation(a.geolocation);
			done.push(`geolocation ${a.geolocation.latitude},${a.geolocation.longitude}`);
		}
		if (a.cpuThrottle) {
			await page.emulateCPUThrottling(a.cpuThrottle === 1 ? null : a.cpuThrottle);
			done.push(`CPU ${a.cpuThrottle}x slower`);
		}
		if (a.visionDeficiency) {
			await page.emulateVisionDeficiency(a.visionDeficiency);
			done.push(`vision ${a.visionDeficiency}`);
		}
		if (a.idle) {
			await page.emulateIdleState(a.idle === "active" ? { isUserActive: true, isScreenUnlocked: true } : { isUserActive: false, isScreenUnlocked: a.idle !== "locked" });
			done.push(`idle ${a.idle}`);
		}
		const vp = await page.evaluate(() => ({ width: innerWidth, height: innerHeight, dpr: devicePixelRatio, ua: navigator.userAgent }));
		return text({ applied: done, now: vp });
	});
}
