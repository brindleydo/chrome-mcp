import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { config } from "../config.js";
import { sleep } from "../browser.js";
import { clip, elementShape, optTabId, pageInfo, resolve, tabId, text } from "./common.js";

const frameField = z.union([z.number().int(), z.string()]).optional().describe("Run in an iframe: index from browser_snapshot (f1 → 1) or part of its URL");

function pickFrame(page, spec) {
	const frames = page.frames();
	if (typeof spec === "number") {
		if (!frames[spec]) throw new Error(`No frame ${spec}`);
		return frames[spec];
	}
	const f = frames.find((fr) => fr.url().includes(spec));
	if (!f) throw new Error(`No frame with URL containing ${spec}`);
	return f;
}

const stringify = (v) => {
	if (v === undefined) return "undefined";
	try {
		const s = JSON.stringify(v, (k, x) => (typeof x === "bigint" ? `${x}n` : x), 2);
		return s ?? String(v);
	} catch {
		return String(v);
	}
};

export function register(tool, bm) {
	tool("evaluate", "Run JavaScript like the DevTools console: top-level await, let/const, and console helpers ($, $$, $x, copy, getEventListeners, monitorEvents, queryObjects, …). Returns the value as JSON; DOM nodes come back with a ref you can use in other tools. With ref/selector the element is passed as `el` and the script runs as a function body (use return).", {
		script: z.string(),
		...elementShape,
		frame: frameField,
		maxChars: z.number().optional(),
		tabId,
	}, async ({ script, ref, selector, frame, maxChars = 50000, tabId }) => {
		const page = await bm.page(tabId);

		if (ref || selector || frame != null) {
			const body = /\breturn\b/.test(script) ? script : `return (${script});`;
			const fn = new Function(`return async (el) => { ${body} }`)();
			let result;
			if (ref || selector) result = await (await resolve(bm, page, { ref, selector })).evaluate(fn);
			else result = await pickFrame(page, frame).evaluate(fn, null);
			return text(clip(stringify(result), maxChars));
		}

		const s = await bm.cdp(page);
		const r = await s.send("Runtime.evaluate", {
			expression: script,
			includeCommandLineAPI: true,
			replMode: true,
			awaitPromise: true,
			userGesture: true,
			generatePreview: true,
			returnByValue: false,
		});
		if (r.exceptionDetails) {
			const ex = r.exceptionDetails;
			throw new Error(ex.exception?.description ?? ex.text ?? "Script threw");
		}
		const res = r.result;
		if (res.subtype === "node" && res.objectId) {
			const tagged = await s.send("Runtime.callFunctionOn", {
				objectId: res.objectId,
				functionDeclaration: "function(){ if (this.nodeType !== 1) return null; const w = window; w.__mcpRefSeq = w.__mcpRefSeq || 0; let v = this.getAttribute('data-mcp-ref'); if (!v) { v = String(++w.__mcpRefSeq); this.setAttribute('data-mcp-ref', v); } return v; }",
				returnByValue: true,
			}).catch(() => null);
			await s.send("Runtime.releaseObject", { objectId: res.objectId }).catch(() => {});
			const n = tagged?.result?.value;
			if (n) bm.stateOf(page).refFrames[0] = page.mainFrame();
			return text(`${res.description}${n ? `  (ref e${n})` : ""}`);
		}
		if (res.objectId) {
			const v = await s.send("Runtime.callFunctionOn", {
				objectId: res.objectId,
				functionDeclaration: "function(){ const seen = new WeakSet(); return JSON.parse(JSON.stringify(this, (k, v) => { if (typeof v === 'bigint') return v + 'n'; if (v instanceof Node) return '[' + (v.nodeName || 'node') + ']'; if (typeof v === 'function') return '[function ' + (v.name || 'anonymous') + ']'; if (v && typeof v === 'object') { if (seen.has(v)) return '[circular]'; seen.add(v); } return v; })); }",
				returnByValue: true,
			}).catch(() => null);
			await s.send("Runtime.releaseObject", { objectId: res.objectId }).catch(() => {});
			if (v?.result && "value" in v.result) return text(clip(stringify(v.result.value), maxChars));
			return text(res.description ?? res.type);
		}
		if (res.type === "undefined") return text("undefined");
		if (res.unserializableValue) return text(res.unserializableValue);
		return text(clip(stringify(res.value), maxChars));
	});

	tool("add_init_script", "Scripts that run at the start of every document in a tab, before page scripts (polyfills, mocks, hooks). List, add or remove.", {
		action: z.enum(["add", "list", "remove"]),
		script: z.string().optional(),
		id: z.string().optional().describe("For remove"),
		runNow: z.boolean().optional().describe("Also run it in the current document"),
		tabId,
	}, async ({ action, script, id, runNow, tabId }) => {
		const page = await bm.page(tabId);
		const st = bm.stateOf(page);
		if (action === "add") {
			if (!script) throw new Error("Give script.");
			const { identifier } = await page.evaluateOnNewDocument(script);
			st.initScripts.push({ id: identifier, preview: script.slice(0, 80) });
			if (runNow) await page.evaluate(script);
			return text(`Added init script ${identifier}.`);
		}
		if (action === "remove") {
			await page.removeScriptToEvaluateOnNewDocument(id);
			st.initScripts = st.initScripts.filter((s) => s.id !== id);
			return text(`Removed ${id}.`);
		}
		return text(st.initScripts.length ? st.initScripts : "No init scripts.");
	});

	tool("wait_for", "Wait for a selector, text to appear or disappear, a URL, network idle, a JS condition, or a fixed time.", {
		selector: z.string().optional(),
		state: z.enum(["visible", "hidden", "attached"]).optional(),
		text: z.string().optional(),
		textGone: z.string().optional(),
		urlIncludes: z.string().optional(),
		networkIdle: z.boolean().optional(),
		predicate: z.string().optional().describe("JS expression that becomes truthy"),
		ms: z.number().optional().describe("Just sleep this long"),
		timeout: z.number().optional().describe("Default 15000"),
		tabId,
	}, async ({ selector, state = "visible", text: t, textGone, urlIncludes, networkIdle, predicate, ms, timeout = 15000, tabId }) => {
		const page = await bm.page(tabId);
		if (ms) await sleep(ms);
		if (selector) await page.waitForSelector(selector, { timeout, visible: state === "visible", hidden: state === "hidden" });
		if (t) await page.waitForFunction((s) => document.body?.innerText.includes(s), { timeout }, t);
		if (textGone) await page.waitForFunction((s) => !document.body?.innerText.includes(s), { timeout }, textGone);
		if (urlIncludes) await page.waitForFunction((s) => location.href.includes(s), { timeout }, urlIncludes);
		if (predicate) await page.waitForFunction(predicate, { timeout });
		if (networkIdle) await page.waitForNetworkIdle({ idleTime: 500, timeout });
		return text(`Done. ${await pageInfo(page)}`);
	});

	tool("console_messages", "Console output and uncaught errors from a tab.", {
		pattern: z.string().optional().describe("Regex filter on text"),
		types: z.array(z.string()).optional().describe("e.g. [\"error\",\"warn\",\"pageerror\"]"),
		limit: z.number().optional(),
		clear: z.boolean().optional(),
		tabId,
	}, async ({ pattern, types, limit = 100, clear, tabId }) => {
		const st = bm.stateOf(await bm.page(tabId));
		const re = pattern ? new RegExp(pattern, "i") : null;
		const rows = st.console.filter((m) => (!types || types.includes(m.type)) && (!re || re.test(m.text))).slice(-limit);
		if (clear) st.console.length = 0;
		return text(rows.length ? rows.map((m) => `[${new Date(m.time).toISOString().slice(11, 23)}] ${m.type}: ${m.text}`).join("\n") : "No messages.");
	});

	tool("cdp", "Send any Chrome DevTools Protocol command (https://chromedevtools.github.io/devtools-protocol/) to the tab or the browser, optionally collecting events for a while afterwards. For anything the other tools don't cover.", {
		method: z.string().describe("e.g. DOM.getDocument, Emulation.setAutoDarkModeOverride, Browser.getHistograms"),
		params: z.record(z.string(), z.any()).optional(),
		scope: z.enum(["page", "browser"]).optional().describe("Default page"),
		events: z.array(z.string()).optional().describe("Event names to collect, e.g. [\"Network.responseReceived\"]"),
		eventWaitMs: z.number().optional().describe("How long to collect events (default 2000)"),
		maxChars: z.number().optional(),
		tabId: optTabId.describe("Needed for scope page"),
	}, async ({ method, params = {}, scope = "page", events = [], eventWaitMs = 2000, maxChars = 50000, tabId }) => {
		const session = scope === "browser" ? await bm.browserCdp() : await bm.cdp(await bm.page(tabId));
		const got = [];
		const handlers = events.map((ev) => {
			const h = (data) => got.length < 500 && got.push({ event: ev, data });
			session.on(ev, h);
			return [ev, h];
		});
		try {
			const result = await session.send(method, params);
			if (events.length) await sleep(eventWaitMs);
			return text(clip(stringify(events.length ? { result, events: got } : result), maxChars));
		} finally {
			for (const [ev, h] of handlers) session.off(ev, h);
		}
	});

	tool("performance", "Performance: runtime metrics plus Web Vitals (FCP, LCP, CLS, TTFB, load timings, resource counts), a Chrome trace file, or JS/CSS code coverage.", {
		action: z.enum(["metrics", "trace_start", "trace_stop", "coverage_start", "coverage_stop"]),
		screenshots: z.boolean().optional().describe("Include screenshots in the trace"),
		tabId,
	}, async ({ action, screenshots, tabId }) => {
		const page = await bm.page(tabId);
		const st = bm.stateOf(page);
		if (action === "metrics") {
			const m = await page.metrics();
			const vitals = await page.evaluate(async () => {
				const nav = performance.getEntriesByType("navigation")[0];
				const paint = Object.fromEntries(performance.getEntriesByType("paint").map((p) => [p.name, Math.round(p.startTime)]));
				const observe = (type) => new Promise((res) => {
					const out = [];
					try {
						new PerformanceObserver((l) => out.push(...l.getEntries())).observe({ type, buffered: true });
					} catch {}
					setTimeout(() => res(out), 150);
				});
				const [lcp, shifts] = await Promise.all([observe("largest-contentful-paint"), observe("layout-shift")]);
				const res = performance.getEntriesByType("resource");
				return {
					ttfb: nav ? Math.round(nav.responseStart - nav.startTime) : null,
					domContentLoaded: nav ? Math.round(nav.domContentLoadedEventEnd) : null,
					load: nav ? Math.round(nav.loadEventEnd) : null,
					fcp: paint["first-contentful-paint"] ?? null,
					lcp: lcp.length ? Math.round(lcp.at(-1).startTime) : null,
					cls: Math.round(shifts.filter((s) => !s.hadRecentInput).reduce((a, s) => a + s.value, 0) * 1000) / 1000,
					transferKB: Math.round(res.reduce((a, r) => a + (r.transferSize || 0), 0) / 1024),
					resources: res.length,
					domNodes: document.getElementsByTagName("*").length,
				};
			});
			const mb = (v) => Math.round((v / 1048576) * 10) / 10;
			return text({ vitalsMs: vitals, runtime: { jsHeapUsedMB: mb(m.JSHeapUsedSize), jsHeapTotalMB: mb(m.JSHeapTotalSize), nodes: m.Nodes, listeners: m.JSEventListeners, documents: m.Documents, frames: m.Frames, layoutCount: m.LayoutCount, styleRecalcs: m.RecalcStyleCount, scriptMs: Math.round(m.ScriptDuration * 1000), layoutMs: Math.round(m.LayoutDuration * 1000), taskMs: Math.round(m.TaskDuration * 1000) } });
		}
		if (action === "trace_start") {
			fs.mkdirSync(config.downloadDir, { recursive: true });
			st.tracePath = path.join(config.downloadDir, `trace-${Date.now()}.json`);
			await page.tracing.start({ path: st.tracePath, screenshots: !!screenshots });
			return text(`Tracing to ${st.tracePath}. Call performance trace_stop when done.`);
		}
		if (action === "trace_stop") {
			await page.tracing.stop();
			return text(`Trace saved: ${st.tracePath} (open it in DevTools › Performance).`);
		}
		if (action === "coverage_start") {
			await Promise.all([page.coverage.startJSCoverage({ resetOnNavigation: false }), page.coverage.startCSSCoverage({ resetOnNavigation: false })]);
			return text("Coverage started. Use the page, then call coverage_stop.");
		}
		const [js, css] = await Promise.all([page.coverage.stopJSCoverage(), page.coverage.stopCSSCoverage()]);
		const summarize = (list) => list.map((e) => {
			const used = e.ranges.reduce((a, r) => a + r.end - r.start, 0);
			return { url: e.url.slice(0, 150), totalKB: Math.round(e.text.length / 102.4) / 10, usedPct: e.text.length ? Math.round((used / e.text.length) * 100) : 0 };
		}).sort((a, b) => b.totalKB - a.totalKB).slice(0, 40);
		return text({ js: summarize(js), css: summarize(css) });
	});

	tool("dialogs", "How alert/confirm/prompt/beforeunload dialogs are answered (automatically, so they never block) and the recent ones.", {
		action: z.enum(["accept", "dismiss"]).optional(),
		promptText: z.string().optional(),
		tabId,
	}, async ({ action, promptText, tabId }) => {
		if (action) bm.dialogPolicy.action = action;
		if (promptText != null) bm.dialogPolicy.promptText = promptText;
		const st = bm.stateOf(await bm.page(tabId));
		return text({ policy: bm.dialogPolicy, recent: st.dialogs.slice(-20) });
	});
}
