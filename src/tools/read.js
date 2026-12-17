import { z } from "zod";
import { snapshotInFrame } from "../snapshot.js";
import { ov } from "../overlay-client.js";
import { clip, elementFor, elementShape, highlightItems, refFor, resolve, tabId, targetShape, text } from "./common.js";

const CURATED_STYLES = [
	"display", "position", "top", "right", "bottom", "left", "z-index", "box-sizing", "width", "height", "min-width", "max-width", "min-height", "max-height",
	"margin", "padding", "border", "border-radius", "outline", "box-shadow", "overflow", "opacity", "visibility", "transform", "transition",
	"color", "background-color", "background-image", "font-family", "font-size", "font-weight", "font-style", "line-height", "letter-spacing", "text-align", "text-decoration", "text-transform", "white-space",
	"flex-direction", "flex-wrap", "flex", "justify-content", "align-items", "align-self", "gap", "grid-template-columns", "grid-template-rows", "grid-area",
	"cursor", "pointer-events", "user-select",
];

/** Runs in the element's frame: everything the inspect tool reports. */
function describeElement(el, opts) {
	const cs = getComputedStyle(el);
	const r = el.getBoundingClientRect();
	const px = (v) => parseFloat(v) || 0;

	const cssPath = (node) => {
		if (node.id && document.querySelectorAll(`#${CSS.escape(node.id)}`).length === 1) return `#${CSS.escape(node.id)}`;
		const parts = [];
		for (let n = node; n && n.nodeType === 1 && n !== document.documentElement; n = n.parentElement) {
			if (n.id && document.querySelectorAll(`#${CSS.escape(n.id)}`).length === 1) {
				parts.unshift(`#${CSS.escape(n.id)}`);
				break;
			}
			let part = n.tagName.toLowerCase();
			const sibs = n.parentElement ? [...n.parentElement.children].filter((c) => c.tagName === n.tagName) : [];
			if (sibs.length > 1) part += `:nth-of-type(${sibs.indexOf(n) + 1})`;
			parts.unshift(part);
		}
		return parts.join(" > ");
	};
	const xpath = (node) => {
		const parts = [];
		for (let n = node; n && n.nodeType === 1; n = n.parentElement) {
			const sibs = n.parentElement ? [...n.parentElement.children].filter((c) => c.tagName === n.tagName) : [];
			parts.unshift(n.tagName.toLowerCase() + (sibs.length > 1 ? `[${sibs.indexOf(n) + 1}]` : ""));
		}
		return "/" + parts.join("/");
	};
	const short = (n) => {
		let s = n.tagName.toLowerCase();
		if (n.id) s += "#" + n.id;
		if (typeof n.className === "string" && n.className.trim()) s += "." + n.className.trim().split(/\s+/).slice(0, 3).join(".");
		return s;
	};

	const parseColor = (c) => {
		const m = /rgba?\(([^)]+)\)/.exec(c);
		if (!m) return null;
		const [r1, g, b, a = 1] = m[1].split(/[ ,/]+/).filter(Boolean).map(Number);
		return { r: r1, g, b, a };
	};
	const lum = ({ r: R, g: G, b: B }) => {
		const f = (v) => {
			v /= 255;
			return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
		};
		return 0.2126 * f(R) + 0.7152 * f(G) + 0.0722 * f(B);
	};
	let bgEl = el;
	let bg = null;
	while (bgEl) {
		const c = parseColor(getComputedStyle(bgEl).backgroundColor);
		if (c && c.a > 0.05) {
			bg = c;
			break;
		}
		bgEl = bgEl.parentElement;
	}
	bg = bg || { r: 255, g: 255, b: 255, a: 1 };
	const fg = parseColor(cs.color);
	let contrast = null;
	if (fg) {
		const l1 = lum(fg);
		const l2 = lum(bg);
		contrast = Math.round(((Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)) * 100) / 100;
	}

	const styles = {};
	const names = opts.all ? [...cs] : [...CURATED, ...(opts.extra || [])];
	for (const n of names) {
		const v = cs.getPropertyValue(n);
		if (v !== "" && v !== "none" && v !== "normal" && v !== "auto" && v !== "0px" && v !== "rgba(0, 0, 0, 0)" || (opts.extra || []).includes(n)) styles[n] = v;
	}

	const cx = r.left + r.width / 2;
	const cy = r.top + r.height / 2;
	const topEl = r.width && r.height ? document.elementFromPoint(cx, cy) : null;
	const covered = topEl && topEl !== el && !el.contains(topEl) ? short(topEl) : null;

	const attrs = {};
	for (const a of el.attributes) if (a.name !== "data-mcp-ref" && a.name !== "style") attrs[a.name] = a.value.length > 200 ? a.value.slice(0, 200) + "…" : a.value;

	return {
		element: short(el),
		tag: el.tagName.toLowerCase(),
		attributes: attrs,
		inlineStyle: el.getAttribute("style") || undefined,
		text: (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 300),
		value: "value" in el ? String(el.value).slice(0, 200) : undefined,
		selector: cssPath(el),
		xpath: xpath(el),
		box: {
			x: Math.round(r.left * 10) / 10, y: Math.round(r.top * 10) / 10, width: Math.round(r.width * 10) / 10, height: Math.round(r.height * 10) / 10,
			margin: [cs.marginTop, cs.marginRight, cs.marginBottom, cs.marginLeft].map(px),
			border: [cs.borderTopWidth, cs.borderRightWidth, cs.borderBottomWidth, cs.borderLeftWidth].map(px),
			padding: [cs.paddingTop, cs.paddingRight, cs.paddingBottom, cs.paddingLeft].map(px),
		},
		visible: r.width > 0 && r.height > 0 && cs.visibility !== "hidden" && cs.display !== "none",
		inViewport: r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth,
		coveredBy: covered,
		focused: document.activeElement === el,
		colors: { color: cs.color, background: `rgba(${bg.r}, ${bg.g}, ${bg.b}, ${bg.a})`, backgroundFrom: bgEl ? short(bgEl) : "default white", contrastRatio: contrast, wcag: contrast == null ? null : contrast >= 7 ? "AAA" : contrast >= 4.5 ? "AA" : contrast >= 3 ? "AA large text only" : "fail" },
		font: { family: cs.fontFamily, size: cs.fontSize, weight: cs.fontWeight, lineHeight: cs.lineHeight },
		styles,
		ancestors: (() => {
			const out = [];
			for (let n = el.parentElement; n && out.length < 4; n = n.parentElement) out.push(short(n));
			return out;
		})(),
		children: el.children.length,
		shadowRoot: el.shadowRoot ? el.shadowRoot.mode || "open" : undefined,
	};
}

export function register(tool, bm) {
	tool("browser_snapshot", "Outline of the page: headings, text and every visible interactive element with a ref (e12, or f1e3 inside iframes) to pass to other tools. Refs stay stable while the element exists. Use this before acting on a page.", {
		includeText: z.boolean().optional().describe("Include plain text blocks (default true)"),
		viewportOnly: z.boolean().optional().describe("Only elements currently on screen (default false)"),
		maxChars: z.number().optional().describe("Truncate output (default 40000)"),
		tabId,
	}, async ({ includeText = true, viewportOnly = false, maxChars = 40000, tabId }) => {
		const page = await bm.page(tabId);
		const st = bm.stateOf(page);
		st.refFrames = [];
		const out = [];
		const frames = page.frames();
		for (let i = 0; i < frames.length; i++) {
			const frame = frames[i];
			if (frame.detached) continue;
			const prefix = i === 0 ? "e" : `f${i}e`;
			st.refFrames[i] = frame;
			const r = await frame.evaluate(snapshotInFrame, { prefix, includeText, viewportOnly, maxTextLen: 200 }).catch(() => null);
			if (!r) continue;
			if (i === 0) {
				out.push(`URL: ${r.url}`, `Title: ${r.title}`, `Scroll: ${r.scroll.x},${r.scroll.y} of height ${r.scroll.height}, viewport ${r.scroll.viewport.join("x")}`, "");
				out.push(...r.lines);
			} else if (r.lines.length) {
				out.push("", `--- iframe f${i}: ${r.url}`, ...r.lines.map((l) => "  " + l));
			}
		}
		let s = out.join("\n");
		if (s.length > maxChars) s = s.slice(0, maxChars) + `\n… truncated (${s.length} chars). Use viewportOnly, scroll, or get_text with a selector.`;
		return text(s);
	});

	tool("get_text", "Visible text (innerText) of the page or of one element.", { ...elementShape, maxChars: z.number().optional(), tabId }, async ({ ref, selector, maxChars = 50000, tabId }) => {
		const page = await bm.page(tabId);
		const s = ref || selector
			? await (await resolve(bm, page, { ref, selector })).evaluate((el) => el.innerText ?? el.textContent)
			: await page.evaluate(() => document.body?.innerText ?? "");
		return text(clip(s, maxChars));
	});

	tool("get_html", "HTML of the page or of one element (outerHTML, or innerHTML).", { ...elementShape, inner: z.boolean().optional(), maxChars: z.number().optional(), tabId }, async ({ ref, selector, inner, maxChars = 100000, tabId }) => {
		const page = await bm.page(tabId);
		const s = ref || selector
			? await (await resolve(bm, page, { ref, selector })).evaluate((el, i) => (i ? el.innerHTML : el.outerHTML), !!inner)
			: await page.content();
		return text(clip(s, maxChars));
	});

	tool("query", "Find elements by selector and/or text across all frames. Returns refs, boxes and visibility for each match.", {
		selector: z.string().optional(),
		text: z.string().optional().describe("Match elements whose own text contains this (case-insensitive)"),
		limit: z.number().int().optional().describe("Default 30"),
		visibleOnly: z.boolean().optional(),
		tabId,
	}, async ({ selector, text: needle, limit = 30, visibleOnly, tabId }) => {
		if (!selector && !needle) throw new Error("Give selector or text.");
		const page = await bm.page(tabId);
		const sel = selector ?? `::-p-text(${needle})`;
		const rows = [];
		let total = 0;
		for (const frame of page.frames()) {
			if (frame.detached) continue;
			const handles = await frame.$$(sel).catch(() => []);
			for (const h of handles) {
				const info = await h.evaluate((el, n) => {
					const r = el.getBoundingClientRect();
					const s = getComputedStyle(el);
					const t = (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim();
					return {
						tag: el.tagName.toLowerCase(),
						text: t.slice(0, 100),
						match: !n || t.toLowerCase().includes(n.toLowerCase()),
						visible: r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none",
					};
				}, selector && needle ? needle : null);
				if (!info.match || (visibleOnly && !info.visible)) continue;
				total++;
				if (rows.length >= limit) continue;
				const box = await h.boundingBox();
				rows.push({ ref: await refFor(bm, page, h), tag: info.tag, text: info.text, visible: info.visible, box: box && { x: Math.round(box.x), y: Math.round(box.y), w: Math.round(box.width), h: Math.round(box.height) } });
			}
		}
		return text({ total, shown: rows.length, matches: rows });
	});

	tool("inspect", "DevTools-style inspection of one element (by ref, selector or the point under x,y): tag, attributes, unique selector and XPath, box model, computed styles, colours with WCAG contrast, font, accessibility role/name, event listeners, and what covers it. Highlights it on the page and returns a ref.", {
		...targetShape,
		styles: z.array(z.string()).optional().describe("Extra computed properties to report"),
		allStyles: z.boolean().optional().describe("Report every computed property"),
		highlight: z.boolean().optional().describe("Draw the DevTools box-model highlight (default true)"),
		tabId,
	}, async ({ ref, selector, x, y, styles, allStyles, highlight = true, tabId }) => {
		const page = await bm.page(tabId);
		const handle = await elementFor(bm, page, { ref, selector, x, y });
		const elRef = await refFor(bm, page, handle);
		const info = await handle.evaluate(
			new Function("el", "opts", `const CURATED = ${JSON.stringify(CURATED_STYLES)}; return (${describeElement.toString()})(el, opts);`),
			{ extra: styles, all: allStyles },
		);
		const ax = await page.accessibility.snapshot({ root: handle, interestingOnly: false }).catch(() => null);
		if (ax) info.accessibility = Object.fromEntries(Object.entries(ax).filter(([k, v]) => k !== "children" && v !== undefined && v !== ""));

		if (handle.frame === page.mainFrame() && !elRef.startsWith("f")) {
			const s = await bm.cdp(page);
			const n = elRef.slice(1);
			const r = await s.send("Runtime.evaluate", {
				expression: `(() => { const el = document.querySelector('[data-mcp-ref="${n}"]'); if (!el) return null; const out = {}; for (const [type, ls] of Object.entries(getEventListeners(el))) out[type] = ls.map(l => ({ capture: l.useCapture, passive: l.passive, once: l.once, fn: String(l.listener).replace(/\\s+/g, " ").slice(0, 140) })); return out; })()`,
				includeCommandLineAPI: true,
				returnByValue: true,
			}).catch(() => null);
			if (r?.result?.value) info.eventListeners = r.result.value;
		}

		if (highlight) {
			const { items, handles } = await highlightItems(page, [{ handle, boxModel: true }]);
			await ov(page, "setHighlights", [items, false], handles).catch(() => {});
		}
		return text({ ref: elRef, ...info });
	});

	tool("accessibility_tree", "Accessibility tree of the page or one element, as Chrome exposes it to screen readers.", {
		...elementShape,
		interestingOnly: z.boolean().optional().describe("Skip generic nodes (default true)"),
		maxChars: z.number().optional(),
		tabId,
	}, async ({ ref, selector, interestingOnly = true, maxChars = 40000, tabId }) => {
		const page = await bm.page(tabId);
		const root = ref || selector ? await resolve(bm, page, { ref, selector }) : undefined;
		const tree = await page.accessibility.snapshot({ root, interestingOnly });
		const lines = [];
		const walk = (n, d) => {
			if (!n) return;
			const props = ["value", "description", "checked", "pressed", "expanded", "selected", "disabled", "focused", "level", "required"]
				.filter((k) => n[k] !== undefined && n[k] !== "" && n[k] !== false)
				.map((k) => (n[k] === true ? k : `${k}=${JSON.stringify(n[k])}`));
			lines.push(`${"  ".repeat(d)}${n.role}${n.name ? ` "${n.name}"` : ""}${props.length ? " " + props.join(" ") : ""}`);
			for (const c of n.children ?? []) walk(c, d + 1);
		};
		walk(tree, 0);
		return text(clip(lines.join("\n") || "(empty)", maxChars));
	});
}
