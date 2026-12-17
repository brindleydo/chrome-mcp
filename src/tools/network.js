import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { PredefinedNetworkConditions } from "puppeteer-core";
import { config } from "../config.js";
import { patternToRegex } from "../browser.js";
import { tabId, text } from "./common.js";

const PRESETS = {
	slow3g: PredefinedNetworkConditions["Slow 3G"],
	fast3g: PredefinedNetworkConditions["Fast 3G"],
	slow4g: PredefinedNetworkConditions["Slow 4G"],
	fast4g: PredefinedNetworkConditions["Fast 4G"],
};

export function register(tool, bm) {
	tool("network_requests", "Requests made by a tab since it was opened (or last cleared).", {
		urlPattern: z.string().optional().describe("Regex on URL"),
		types: z.array(z.string()).optional().describe("Resource types: document, xhr, fetch, script, image, stylesheet, font, media, websocket…"),
		methods: z.array(z.string()).optional(),
		failedOnly: z.boolean().optional().describe("Failed or HTTP >= 400"),
		limit: z.number().optional(),
		clear: z.boolean().optional(),
		tabId,
	}, async ({ urlPattern, types, methods, failedOnly, limit = 100, clear, tabId }) => {
		const st = bm.stateOf(await bm.page(tabId));
		const re = urlPattern ? new RegExp(urlPattern, "i") : null;
		const rows = st.network
			.filter((r) => (!types || types.includes(r.type)) && (!methods || methods.includes(r.method)) && (!re || re.test(r.url)) && (!failedOnly || r.failure || r.status >= 400))
			.slice(-limit);
		if (clear) {
			st.network.length = 0;
			st.requests.clear();
		}
		return text(rows.length ? rows.map((r) => `#${r.id} ${r.method} ${r.status ?? r.failure ?? "pending"} ${r.type}${r.endTime ? ` ${r.endTime - r.time}ms` : ""} ${r.url.slice(0, 300)}`).join("\n") : "No requests.");
	});

	tool("network_request_detail", "Headers, post data, timing and response body of one request from network_requests.", {
		id: z.number().int(),
		maxBodyChars: z.number().optional(),
		tabId,
	}, async ({ id, maxBodyChars = 20000, tabId }) => {
		const st = bm.stateOf(await bm.page(tabId));
		const r = st.network.find((x) => x.id === id);
		if (!r) throw new Error(`Request #${id} not found.`);
		const out = { id, method: r.method, url: r.url, type: r.type, status: r.status, failure: r.failure, requestHeaders: r._req?.headers(), postData: r._req?.postData() };
		if (r._res) {
			out.responseHeaders = r._res.headers();
			out.remoteAddress = r._res.remoteAddress();
			out.fromCache = r._res.fromCache();
			out.fromServiceWorker = r._res.fromServiceWorker();
			out.timing = r._res.timing();
			try {
				const body = await r._res.text();
				out.body = body.length > maxBodyChars ? body.slice(0, maxBodyChars) + "… truncated" : body;
			} catch (e) {
				out.body = `(unavailable: ${e.message})`;
			}
		}
		return text(out);
	});

	tool("network_export_har", "Save the tab's captured requests as a HAR file (open in DevTools › Network or any HAR viewer).", {
		file: z.string().optional().describe("Output path; relative goes to the downloads folder"),
		bodies: z.boolean().optional().describe("Include text response bodies (slower)"),
		tabId,
	}, async ({ file, bodies, tabId }) => {
		const page = await bm.page(tabId);
		const st = bm.stateOf(page);
		const hdrs = (h = {}) => Object.entries(h).map(([name, value]) => ({ name, value: String(value) }));
		const entries = [];
		for (const r of st.network) {
			const res = r._res;
			let content = { size: 0, mimeType: res?.headers()["content-type"] ?? "" };
			if (bodies && res && ["document", "xhr", "fetch", "script", "stylesheet"].includes(r.type)) {
				const t = await res.text().catch(() => null);
				if (t != null) content = { ...content, size: t.length, text: t };
			}
			entries.push({
				startedDateTime: new Date(r.time).toISOString(),
				time: r.endTime ? r.endTime - r.time : 0,
				request: { method: r.method, url: r.url, httpVersion: "HTTP/1.1", headers: hdrs(r._req?.headers()), queryString: [], cookies: [], headersSize: -1, bodySize: r._req?.postData()?.length ?? 0, postData: r._req?.postData() ? { mimeType: r._req.headers()["content-type"] ?? "", text: r._req.postData() } : undefined },
				response: { status: r.status ?? 0, statusText: r.failure ?? "", httpVersion: "HTTP/1.1", headers: hdrs(res?.headers()), cookies: [], content, redirectURL: "", headersSize: -1, bodySize: -1 },
				cache: {},
				timings: { send: 0, wait: r.endTime ? r.endTime - r.time : 0, receive: 0 },
				_resourceType: r.type,
			});
		}
		const har = { log: { version: "1.2", creator: { name: "chrome-mcp", version: "2.0" }, pages: [], entries } };
		fs.mkdirSync(config.downloadDir, { recursive: true });
		const out = path.resolve(config.downloadDir, file ?? `network-${Date.now()}.har`);
		fs.writeFileSync(out, JSON.stringify(har, null, 1));
		return text(`Saved ${entries.length} entries to ${out}`);
	});

	tool("network_conditions", "Throttle or cut the tab's network (offline, slow3g, fast3g, slow4g, fast4g, custom), and turn the HTTP cache off/on.", {
		preset: z.enum(["none", "offline", "slow3g", "fast3g", "slow4g", "fast4g", "custom"]).optional(),
		latencyMs: z.number().optional().describe("custom"),
		downloadKbps: z.number().optional().describe("custom"),
		uploadKbps: z.number().optional().describe("custom"),
		cacheDisabled: z.boolean().optional(),
		tabId,
	}, async ({ preset, latencyMs = 0, downloadKbps = -1, uploadKbps = -1, cacheDisabled, tabId }) => {
		const page = await bm.page(tabId);
		const done = [];
		if (preset) {
			await page.setOfflineMode(preset === "offline");
			if (preset === "none" || preset === "offline") await page.emulateNetworkConditions(null);
			else if (preset === "custom") await page.emulateNetworkConditions({ latency: latencyMs, download: downloadKbps < 0 ? -1 : (downloadKbps * 1024) / 8, upload: uploadKbps < 0 ? -1 : (uploadKbps * 1024) / 8 });
			else await page.emulateNetworkConditions(PRESETS[preset]);
			done.push(`network ${preset}`);
		}
		if (cacheDisabled != null) {
			await page.setCacheEnabled(!cacheDisabled);
			done.push(`cache ${cacheDisabled ? "disabled" : "enabled"}`);
		}
		return text(done.length ? `Set ${done.join(", ")}.` : "Nothing changed.");
	});

	tool("network_rules", "Intercept requests in every tab of your session: block them, answer with a mock response, change headers/URL/method, or add delay. Rules match by URL glob (* wildcard) or /regex/, optionally by resource type.", {
		action: z.enum(["add", "list", "remove", "clear"]),
		urlPattern: z.string().optional().describe("e.g. *://*.doubleclick.net/* or /api\\/v1\\/users/"),
		ruleAction: z.enum(["block", "fulfill", "modify", "delay"]).optional().describe("What to do with matches (add)"),
		resourceTypes: z.array(z.string()).optional(),
		status: z.number().int().optional().describe("fulfill"),
		body: z.string().optional().describe("fulfill"),
		contentType: z.string().optional().describe("fulfill"),
		headers: z.record(z.string(), z.string()).optional().describe("fulfill: response headers"),
		requestHeaders: z.record(z.string(), z.string()).optional().describe("modify: headers to add/override"),
		redirectUrl: z.string().optional().describe("modify: send the request here instead"),
		method: z.string().optional().describe("modify: override method"),
		postData: z.string().optional().describe("modify: override body"),
		delayMs: z.number().optional().describe("Delay before handling (any action)"),
		id: z.number().int().optional().describe("remove"),
		tabId: tabId.describe("Any tab of your session; rules apply to all its tabs"),
	}, async (a) => {
		await bm.page(a.tabId);
		const sessionId = bm.store.findTab(a.tabId).session.id;
		const mine = () => bm.rules.filter((r) => r.sessionId === sessionId);
		if (a.action === "list") return text(mine().length ? mine() : "No rules.");
		if (a.action === "clear") bm.rules = bm.rules.filter((r) => r.sessionId !== sessionId);
		else if (a.action === "remove") bm.rules = bm.rules.filter((r) => !(r.sessionId === sessionId && r.id === a.id));
		else {
			if (!a.urlPattern) throw new Error("Give urlPattern.");
			patternToRegex(a.urlPattern);
			const action = a.ruleAction === "delay" ? "modify" : (a.ruleAction ?? "block");
			const rule = { id: bm.nextRuleId++, sessionId, urlPattern: a.urlPattern, action, hits: 0 };
			for (const k of ["resourceTypes", "status", "body", "contentType", "headers", "requestHeaders", "redirectUrl", "method", "postData", "delayMs"]) if (a[k] != null) rule[k] = a[k];
			bm.rules.push(rule);
		}
		const tabIds = new Set(bm.store.session(sessionId).tabs.map((t) => t.id));
		for (const id of tabIds) await bm.page(id).catch(() => {});
		await bm.syncInterceptionAll();
		return text({ rules: mine(), interception: mine().length ? "on (HTTP cache is bypassed while rules exist)" : "off" });
	});

	tool("set_headers", "Send extra HTTP headers with every request from this tab (empty object clears).", { headers: z.record(z.string(), z.string()), tabId }, async ({ headers, tabId }) => {
		await (await bm.page(tabId)).setExtraHTTPHeaders(headers);
		return text("Headers set.");
	});
}
