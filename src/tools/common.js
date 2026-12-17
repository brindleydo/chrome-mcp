import { z } from "zod";
import { sleep } from "../browser.js";
import { ovQuiet } from "../overlay-client.js";

export const tabId = z.string().describe("Session tab id, e.g. t-3fa21c (from session_create, session_resume or tab_new)");
export const optTabId = z.string().optional().describe("Session tab id, e.g. t-3fa21c");

export const refField = z.string().optional().describe("Element ref from browser_snapshot, query or inspect, e.g. e12 or f1e3");
export const selectorField = z.string().optional().describe("Puppeteer selector: CSS, ::-p-text(...), ::-p-xpath(...), ::-p-aria(...), or pierce/...");

/** Element target: ref or selector. */
export const elementShape = { ref: refField, selector: selectorField };

/** Element or point target. Points are viewport CSS pixels of the top frame. */
export const targetShape = {
	ref: refField,
	selector: selectorField,
	x: z.number().optional().describe("Viewport x in CSS px (use with y instead of ref/selector)"),
	y: z.number().optional().describe("Viewport y in CSS px"),
};
export const targetObject = z.object(targetShape);

export const text = (s) => ({ content: [{ type: "text", text: typeof s === "string" ? s : JSON.stringify(s, null, 2) }] });

export const clip = (s, n) => (s.length > n ? s.slice(0, n) + `\n… truncated (${s.length} chars)` : s);

export async function pageInfo(page) {
	const url = page.url();
	return `Tab: ${url.length > 200 ? url.slice(0, 199) + "…" : url} — ${await page.title().catch(() => "")}`;
}

export async function settle(page, ms = 400) {
	await Promise.race([page.waitForNetworkIdle({ idleTime: 300, timeout: ms + 2000 }).catch(() => {}), sleep(ms + 2000)]);
}

const hasPoint = (t) => t && t.x != null && t.y != null;
const hasElement = (t) => t && (t.ref || t.selector);

/** Resolve {ref|selector} to an ElementHandle. */
export async function resolve(bm, page, { ref, selector }, { timeout = 5000 } = {}) {
	if (ref) {
		const m = /^(?:f(\d+))?e(\d+)$/.exec(ref.trim());
		if (!m) throw new Error(`Bad ref "${ref}". Expected something like e12 or f1e3.`);
		const st = bm.stateOf(page);
		const frame = m[1] ? st.refFrames[Number(m[1])] : page.mainFrame();
		if (!frame || frame.detached) throw new Error(`Frame for ref ${ref} is gone. Take a new snapshot.`);
		const el = await frame.$(`pierce/[data-mcp-ref="${m[2]}"]`);
		if (!el) throw new Error(`Ref ${ref} not found. The page changed; take a new snapshot.`);
		return el;
	}
	if (selector) {
		const el = await page.waitForSelector(selector, { timeout }).catch(() => null);
		if (!el) throw new Error(`No element matches selector ${selector}`);
		return el;
	}
	throw new Error("Give ref, selector, or x and y.");
}

/** Deepest element at a viewport point, descending into iframes and open shadow roots. */
export async function elementAtPoint(page, x, y) {
	let frame = page.mainFrame();
	let lx = x;
	let ly = y;
	for (let depth = 0; depth < 10; depth++) {
		const h = await frame.evaluateHandle((px, py) => {
			let el = document.elementFromPoint(px, py);
			while (el?.shadowRoot) {
				const inner = el.shadowRoot.elementFromPoint(px, py);
				if (!inner || inner === el) break;
				el = inner;
			}
			return el;
		}, lx, ly);
		const el = h.asElement();
		if (!el) return null;
		const isFrame = await el.evaluate((e) => e.tagName === "IFRAME" || e.tagName === "FRAME");
		if (!isFrame) return el;
		const child = await el.contentFrame();
		if (!child) return el;
		const off = await el.evaluate((e) => {
			const r = e.getBoundingClientRect();
			const s = getComputedStyle(e);
			return { x: r.left + parseFloat(s.borderLeftWidth) + parseFloat(s.paddingLeft), y: r.top + parseFloat(s.borderTopWidth) + parseFloat(s.paddingTop) };
		});
		lx -= off.x;
		ly -= off.y;
		frame = child;
	}
	return null;
}

/** ElementHandle for a target (ref, selector or point). */
export async function elementFor(bm, page, t) {
	if (hasElement(t)) return resolve(bm, page, t);
	if (hasPoint(t)) {
		const el = await elementAtPoint(page, t.x, t.y);
		if (!el) throw new Error(`Nothing at ${t.x},${t.y}`);
		return el;
	}
	throw new Error("Give ref, selector, or x and y.");
}

/** Give an element a stable ref (same numbering as browser_snapshot) and return it. */
export async function refFor(bm, page, handle) {
	const st = bm.stateOf(page);
	const frames = page.frames();
	let i = frames.indexOf(handle.frame);
	if (i < 0) i = 0;
	st.refFrames[i] = frames[i];
	const n = await handle.evaluate((el) => {
		const w = window;
		w.__mcpRefSeq = w.__mcpRefSeq || 0;
		let v = el.getAttribute("data-mcp-ref");
		if (!v) {
			v = String(++w.__mcpRefSeq);
			el.setAttribute("data-mcp-ref", v);
		}
		return v;
	});
	return `${i > 0 ? `f${i}` : ""}e${n}`;
}

/** Bounding box of an element in top-frame viewport coordinates, scrolled into view if needed. */
export async function boxFor(handle, { scroll = true } = {}) {
	if (scroll && !(await handle.isIntersectingViewport({ threshold: 0.5 }).catch(() => true))) await handle.scrollIntoView().catch(() => {});
	const box = await handle.boundingBox();
	if (!box) throw new Error("Element has no layout box (hidden or detached).");
	return box;
}

/** Viewport point for a target: the given x,y or the centre of the element. */
export async function pointFor(bm, page, t, opts) {
	if (hasPoint(t) && !hasElement(t)) return { x: t.x, y: t.y };
	const handle = await resolve(bm, page, t);
	const box = await boxFor(handle, opts);
	return { x: box.x + box.width / 2, y: box.y + box.height / 2, handle, box };
}

/** Box for a target; a point becomes a zero-size box. */
export async function rectFor(bm, page, t) {
	if (hasPoint(t) && !hasElement(t)) return { x: t.x, y: t.y, width: 0, height: 0 };
	return boxFor(await resolve(bm, page, t), { scroll: false });
}

export async function scrollOffset(page) {
	return page.evaluate(() => ({ x: window.visualViewport?.pageLeft ?? scrollX, y: window.visualViewport?.pageTop ?? scrollY, w: innerWidth, h: innerHeight, dpr: devicePixelRatio }));
}

// ---------- virtual cursor ----------

const ease = (t) => (t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2);

/** Move the real mouse and the on-screen virtual cursor to x,y, animated per cursor speed. */
export async function moveCursor(bm, page, x, y, { animate = true } = {}) {
	const st = bm.stateOf(page);
	const cs = bm.cursorSettings;
	const from = st.cursor.x == null ? { x, y } : st.cursor;
	const dist = Math.hypot(x - from.x, y - from.y);
	let steps = 1;
	if (animate && cs.speed !== "instant" && dist > 2) {
		steps = cs.speed === "slow" ? Math.min(60, Math.max(8, Math.round(dist / 12))) : Math.min(14, Math.max(3, Math.round(dist / 60)));
	}
	for (let i = 1; i <= steps; i++) {
		const t = ease(i / steps);
		const px = from.x + (x - from.x) * t;
		const py = from.y + (y - from.y) * t;
		await page.mouse.move(px, py);
		if (cs.visible) await ovQuiet(page, "setCursor", [{ x: px, y: py, visible: true, color: cs.color }]);
		if (cs.speed === "slow") await sleep(12);
	}
	st.cursor = { x, y };
}

export async function cursorPress(bm, page, pressed) {
	if (bm.cursorSettings.visible) await ovQuiet(page, "setCursor", [{ pressed }]);
}

export async function cursorRipple(bm, page, x, y) {
	if (bm.cursorSettings.visible) await ovQuiet(page, "ripple", [x, y]);
}

/** Highlight items for the overlay: live tracking for top-frame elements, static boxes for iframe content. */
export async function highlightItems(page, entries) {
	const scroll = await scrollOffset(page);
	const items = [];
	const handles = [];
	for (const e of entries) {
		const base = { color: e.color, label: e.label, boxModel: e.boxModel };
		if (e.handle && e.handle.frame === page.mainFrame()) {
			items.push({ ...base, h: handles.length });
			handles.push(e.handle);
		} else if (e.handle) {
			const bm = await e.handle.boxModel();
			if (!bm) continue;
			const q = (quad) => {
				const xs = quad.map((p) => p.x);
				const ys = quad.map((p) => p.y);
				return { x: Math.min(...xs) + scroll.x, y: Math.min(...ys) + scroll.y, w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys) };
			};
			const docBox = { margin: q(bm.margin), border: q(bm.border), padding: q(bm.padding), content: q(bm.content) };
			items.push({ ...base, doc: docBox.border, docBox });
		} else if (e.rect) {
			items.push({ ...base, doc: { x: e.rect.x + scroll.x, y: e.rect.y + scroll.y, w: e.rect.width, h: e.rect.height } });
		}
	}
	return { items, handles };
}
