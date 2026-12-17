import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { sleep } from "../browser.js";
import { ovQuiet } from "../overlay-client.js";
import {
	cursorPress, cursorRipple, elementShape, moveCursor, pageInfo, pointFor, resolve, settle, tabId, targetObject, targetShape, text,
} from "./common.js";

const button = z.enum(["left", "right", "middle"]).optional();
const modifiers = z.array(z.enum(["Control", "Shift", "Alt", "Meta"])).optional();

function parseCombo(combo) {
	const alias = { ctrl: "Control", control: "Control", cmd: "Meta", meta: "Meta", win: "Meta", alt: "Alt", option: "Alt", shift: "Shift", esc: "Escape", enter: "Enter", return: "Enter", del: "Delete", space: " ", up: "ArrowUp", down: "ArrowDown", left: "ArrowLeft", right: "ArrowRight", pgup: "PageUp", pgdn: "PageDown" };
	return combo.split("+").map((p) => p.trim()).filter(Boolean).map((p) => alias[p.toLowerCase()] ?? (p.length === 1 ? p : p[0].toUpperCase() + p.slice(1)));
}

async function withModifiers(page, mods = [], fn) {
	for (const m of mods) await page.keyboard.down(m);
	try {
		return await fn();
	} finally {
		for (const m of [...mods].reverse()) await page.keyboard.up(m);
	}
}

/** Cursor-driven click at a point: move, press, optional hold, release. */
async function clickAt(bm, page, x, y, { button = "left", clickCount = 1, holdMs = 0 } = {}) {
	await moveCursor(bm, page, x, y);
	for (let i = 1; i <= clickCount; i++) {
		await cursorPress(bm, page, true);
		await page.mouse.down({ button, clickCount: i });
		if (holdMs) await sleep(holdMs);
		await page.mouse.up({ button, clickCount: i });
		await cursorPress(bm, page, false);
	}
	await cursorRipple(bm, page, x, y);
}

async function activePageInfo(bm, page) {
	await sleep(150);
	const opened = bm.takePopups(bm.idOf(page));
	return (await pageInfo(page)) + (opened.length ? ` It opened new tab(s) ${opened.join(", ")} in the same group.` : "");
}

export function register(tool, bm) {
	tool("cursor", "The virtual cursor drawn on the page that every mouse action moves. Move it (to an element, a point, or by dx/dy), read its position, or change how it looks and moves.", {
		action: z.enum(["get", "move", "show", "hide", "settings"]),
		...targetShape,
		dx: z.number().optional(),
		dy: z.number().optional(),
		speed: z.enum(["instant", "fast", "slow"]).optional().describe("Animation of cursor moves (settings)"),
		color: z.string().optional().describe("CSS colour (settings)"),
		crosshair: z.boolean().optional().describe("Show crosshair lines and coordinates at the cursor (settings)"),
		tabId,
	}, async ({ action, ref, selector, x, y, dx, dy, speed, color, crosshair, tabId }) => {
		const page = await bm.page(tabId);
		const st = bm.stateOf(page);
		const cs = bm.cursorSettings;
		if (action === "settings") {
			if (speed) cs.speed = speed;
			if (color) cs.color = color;
			if (crosshair != null) {
				cs.crosshair = crosshair;
				st.modes.crosshair = crosshair;
				await ovQuiet(page, "setCrosshair", [crosshair]);
			}
			if (cs.visible && st.cursor.x != null) await ovQuiet(page, "setCursor", [{ color: cs.color, visible: true }]);
			return text(cs);
		}
		if (action === "show" || action === "hide") {
			cs.visible = action === "show";
			if (st.cursor.x == null) {
				const vp = await page.evaluate(() => [innerWidth / 2, innerHeight / 2]);
				st.cursor = { x: vp[0], y: vp[1] };
			}
			await ovQuiet(page, "setCursor", [{ x: st.cursor.x, y: st.cursor.y, visible: cs.visible, color: cs.color }]);
			return text(`Cursor ${action === "show" ? "shown" : "hidden"} at ${Math.round(st.cursor.x)},${Math.round(st.cursor.y)}.`);
		}
		if (action === "move") {
			let p;
			if (dx != null || dy != null) {
				const cur = st.cursor.x == null ? { x: 0, y: 0 } : st.cursor;
				p = { x: cur.x + (dx ?? 0), y: cur.y + (dy ?? 0) };
			} else p = await pointFor(bm, page, { ref, selector, x, y });
			await moveCursor(bm, page, p.x, p.y);
		}
		const under = st.cursor.x == null ? null : await page.evaluate((px, py) => {
			const el = document.elementFromPoint(px, py);
			if (!el) return null;
			let s = el.tagName.toLowerCase();
			if (el.id) s += "#" + el.id;
			if (typeof el.className === "string" && el.className.trim()) s += "." + el.className.trim().split(/\s+/).slice(0, 2).join(".");
			return { element: s, cursor: getComputedStyle(el).cursor, text: (el.innerText || "").trim().slice(0, 60) };
		}, st.cursor.x, st.cursor.y);
		return text({ x: st.cursor.x, y: st.cursor.y, under, settings: cs });
	});

	tool("click", "Click an element or point with the virtual cursor. Supports right/middle button, double/triple click, modifier keys, and press-and-hold.", {
		...targetShape,
		button,
		clickCount: z.number().int().min(1).max(3).optional().describe("2 = double click, 3 = triple click"),
		holdMs: z.number().optional().describe("Keep the button pressed this long (long press / hold)"),
		modifiers,
		force: z.boolean().optional().describe("Dispatch el.click() in JS instead of a real mouse click"),
		tabId,
	}, async ({ ref, selector, x, y, button: btn = "left", clickCount = 1, holdMs = 0, modifiers: mods, force, tabId }) => {
		const page = await bm.page(tabId);
		if (force) {
			await (await resolve(bm, page, { ref, selector })).evaluate((e) => e.click());
		} else {
			const p = await pointFor(bm, page, { ref, selector, x, y });
			await withModifiers(page, mods, () => clickAt(bm, page, p.x, p.y, { button: btn, clickCount, holdMs }));
		}
		await settle(page);
		return text(`Clicked. ${await activePageInfo(bm, page)}`);
	});

	tool("click_repeat", "Click the same element or point many times quickly (click spamming), e.g. for counters, games or rate-limit tests.", {
		...targetShape,
		count: z.number().int().min(1).max(5000),
		intervalMs: z.number().min(0).optional().describe("Pause between clicks (default 50)"),
		button,
		tabId,
	}, async ({ ref, selector, x, y, count, intervalMs = 50, button: btn = "left", tabId }) => {
		const page = await bm.page(tabId);
		const p = await pointFor(bm, page, { ref, selector, x, y });
		await moveCursor(bm, page, p.x, p.y);
		const t0 = Date.now();
		for (let i = 0; i < count; i++) {
			await page.mouse.down({ button: btn });
			await page.mouse.up({ button: btn });
			if (i % 10 === 0) await cursorRipple(bm, page, p.x, p.y);
			if (intervalMs) await sleep(intervalMs);
		}
		const secs = (Date.now() - t0) / 1000;
		return text(`Clicked ${count} times in ${secs.toFixed(2)}s (${(count / secs).toFixed(1)}/s).`);
	});

	tool("hover", "Move the virtual cursor over an element or point (triggers hover styles and menus).", { ...targetShape, tabId }, async ({ ref, selector, x, y, tabId }) => {
		const page = await bm.page(tabId);
		const p = await pointFor(bm, page, { ref, selector, x, y });
		await moveCursor(bm, page, p.x, p.y);
		return text(`Hovering at ${Math.round(p.x)},${Math.round(p.y)}.`);
	});

	tool("mouse", "Low-level mouse at the virtual cursor or a point: move, down, up, hold (press for durationMs), or wheel.", {
		action: z.enum(["move", "down", "up", "hold", "wheel"]),
		x: z.number().optional(),
		y: z.number().optional(),
		button,
		durationMs: z.number().optional().describe("For hold"),
		deltaX: z.number().optional(),
		deltaY: z.number().optional(),
		tabId,
	}, async ({ action, x, y, button: btn = "left", durationMs = 1000, deltaX = 0, deltaY = 0, tabId }) => {
		const page = await bm.page(tabId);
		if (x != null && y != null) await moveCursor(bm, page, x, y);
		if (action === "down" || action === "hold") {
			await cursorPress(bm, page, true);
			await page.mouse.down({ button: btn });
		}
		if (action === "hold") await sleep(durationMs);
		if (action === "up" || action === "hold") {
			await page.mouse.up({ button: btn });
			await cursorPress(bm, page, false);
		}
		if (action === "wheel") await page.mouse.wheel({ deltaX, deltaY });
		const c = bm.stateOf(page).cursor;
		return text(`mouse ${action} at ${Math.round(c.x ?? 0)},${Math.round(c.y ?? 0)}.`);
	});

	tool("drag", "Press at one element/point, move to another, release. Works for sliders, sortable lists, canvas drawing.", {
		from: targetObject,
		to: targetObject,
		steps: z.number().int().optional().describe("Intermediate mouse moves (default 20)"),
		holdMs: z.number().optional().describe("Pause after pressing, for libraries that need a long press to start dragging"),
		tabId,
	}, async ({ from, to, steps = 20, holdMs = 0, tabId }) => {
		const page = await bm.page(tabId);
		const a = await pointFor(bm, page, from);
		const b = await pointFor(bm, page, to, { scroll: false });
		await moveCursor(bm, page, a.x, a.y);
		await cursorPress(bm, page, true);
		await page.mouse.down();
		if (holdMs) await sleep(holdMs);
		const st = bm.stateOf(page);
		for (let i = 1; i <= steps; i++) {
			const px = a.x + ((b.x - a.x) * i) / steps;
			const py = a.y + ((b.y - a.y) * i) / steps;
			await page.mouse.move(px, py);
			if (bm.cursorSettings.visible) await ovQuiet(page, "setCursor", [{ x: px, y: py, visible: true }]);
			await sleep(8);
		}
		st.cursor = { x: b.x, y: b.y };
		await page.mouse.up();
		await cursorPress(bm, page, false);
		return text(`Dragged (${Math.round(a.x)},${Math.round(a.y)}) → (${Math.round(b.x)},${Math.round(b.y)}).`);
	});

	tool("tap", "Touch tap on an element or point (touch events, for mobile layouts). count 2 = double tap; holdMs = long press.", {
		...targetShape,
		count: z.number().int().min(1).max(10).optional(),
		holdMs: z.number().optional(),
		tabId,
	}, async ({ ref, selector, x, y, count = 1, holdMs = 0, tabId }) => {
		const page = await bm.page(tabId);
		const p = await pointFor(bm, page, { ref, selector, x, y });
		await moveCursor(bm, page, p.x, p.y, { animate: false });
		for (let i = 0; i < count; i++) {
			const t = await page.touchscreen.touchStart(p.x, p.y);
			if (holdMs) await sleep(holdMs);
			await t.end();
			await cursorRipple(bm, page, p.x, p.y);
			if (i < count - 1) await sleep(80);
		}
		await settle(page);
		return text(`Tapped ${count}x at ${Math.round(p.x)},${Math.round(p.y)}. ${await activePageInfo(bm, page)}`);
	});

	tool("swipe", "Touch swipe from an element/point, either to another target or in a direction by a distance.", {
		from: targetObject,
		to: targetObject.optional(),
		direction: z.enum(["up", "down", "left", "right"]).optional(),
		distance: z.number().optional().describe("px for direction swipes (default 300)"),
		durationMs: z.number().optional().describe("Default 300"),
		tabId,
	}, async ({ from, to, direction, distance = 300, durationMs = 300, tabId }) => {
		const page = await bm.page(tabId);
		const a = await pointFor(bm, page, from);
		let b;
		if (to) b = await pointFor(bm, page, to, { scroll: false });
		else {
			const d = { up: [0, -1], down: [0, 1], left: [-1, 0], right: [1, 0] }[direction ?? "up"];
			b = { x: a.x + d[0] * distance, y: a.y + d[1] * distance };
		}
		const steps = Math.max(5, Math.round(durationMs / 16));
		const t = await page.touchscreen.touchStart(a.x, a.y);
		for (let i = 1; i <= steps; i++) {
			const px = a.x + ((b.x - a.x) * i) / steps;
			const py = a.y + ((b.y - a.y) * i) / steps;
			await t.move(px, py);
			if (bm.cursorSettings.visible) await ovQuiet(page, "setCursor", [{ x: px, y: py, visible: true }]);
			await sleep(durationMs / steps);
		}
		await t.end();
		bm.stateOf(page).cursor = { x: b.x, y: b.y };
		return text(`Swiped (${Math.round(a.x)},${Math.round(a.y)}) → (${Math.round(b.x)},${Math.round(b.y)}).`);
	});

	tool("type", "Type text into an element (focused first) or wherever focus is. mode keys sends real keystrokes; insert pastes the whole string at once (fast, good for long or Vietnamese/IME text).", {
		...elementShape,
		text: z.string(),
		mode: z.enum(["keys", "insert"]).optional().describe("Default keys"),
		clear: z.boolean().optional().describe("Clear the existing value first (default true when an element is given)"),
		submit: z.boolean().optional().describe("Press Enter afterwards"),
		delay: z.number().optional().describe("ms between keystrokes (keys mode)"),
		tabId,
	}, async ({ ref, selector, text: value, mode = "keys", clear, submit, delay = 0, tabId }) => {
		const page = await bm.page(tabId);
		if (ref || selector) {
			const el = await resolve(bm, page, { ref, selector });
			const p = await pointFor(bm, page, { ref, selector }).catch(() => null);
			if (p) await moveCursor(bm, page, p.x, p.y);
			await el.focus();
			if (clear ?? true) {
				await el.evaluate((n) => {
					if ("value" in n && n.tagName !== "SELECT") {
						n.select?.();
						n.value = "";
						n.dispatchEvent(new Event("input", { bubbles: true }));
					} else if (n.isContentEditable) {
						const r = document.createRange();
						r.selectNodeContents(n);
						const s = getSelection();
						s.removeAllRanges();
						s.addRange(r);
						document.execCommand("delete");
					}
				});
			}
		}
		if (mode === "insert") await page.keyboard.sendCharacter(value);
		else await page.keyboard.type(value, { delay });
		if (submit) await page.keyboard.press("Enter");
		await settle(page, submit ? 800 : 100);
		return text(`Typed ${value.length} chars.${submit ? " Pressed Enter." : ""}`);
	});

	tool("press_key", "Press a key or combo (Enter, Escape, Tab, ArrowDown, Control+A, Control+Shift+T…), hold it, or send key down/up separately.", {
		key: z.string(),
		action: z.enum(["press", "down", "up"]).optional().describe("Default press"),
		holdMs: z.number().optional().describe("Keep the key down this long (press only)"),
		repeat: z.number().int().optional(),
		...elementShape,
		tabId,
	}, async ({ key, action = "press", holdMs = 0, repeat = 1, ref, selector, tabId }) => {
		const page = await bm.page(tabId);
		if (ref || selector) await (await resolve(bm, page, { ref, selector })).focus();
		const keys = parseCombo(key);
		if (action === "down") {
			for (const k of keys) await page.keyboard.down(k);
		} else if (action === "up") {
			for (const k of [...keys].reverse()) await page.keyboard.up(k);
		} else {
			for (let i = 0; i < repeat; i++) {
				for (const k of keys) await page.keyboard.down(k);
				if (holdMs) await sleep(holdMs);
				for (const k of [...keys].reverse()) await page.keyboard.up(k);
			}
		}
		await settle(page, 200);
		return text(`${action === "press" ? "Pressed" : `Key ${action}`} ${key}${repeat > 1 ? ` x${repeat}` : ""}.`);
	});

	tool("scroll", "Scroll the page or an element. mode js jumps; mode wheel sends real mouse-wheel events at the cursor (triggers lazy loading and wheel handlers). Can scroll until some text or selector shows up.", {
		...elementShape,
		mode: z.enum(["js", "wheel"]).optional().describe("Default js"),
		intoView: z.boolean().optional().describe("Scroll the given element into view"),
		dx: z.number().optional(),
		dy: z.number().optional().describe("Pixels; positive scrolls down. Default ~one screen"),
		to: z.enum(["top", "bottom", "left", "right"]).optional(),
		untilText: z.string().optional().describe("Keep scrolling until this text is visible"),
		untilSelector: z.string().optional().describe("Keep scrolling until this selector is visible"),
		maxSteps: z.number().int().optional().describe("For until*, default 30"),
		x: z.number().optional().describe("Wheel position (default: the cursor, or viewport centre)"),
		y: z.number().optional(),
		tabId,
	}, async ({ ref, selector, mode = "js", intoView, dx = 0, dy, to, untilText, untilSelector, maxSteps = 30, x, y, tabId }) => {
		const page = await bm.page(tabId);
		const el = ref || selector ? await resolve(bm, page, { ref, selector }) : null;
		if (el && intoView) {
			await el.scrollIntoView();
			return text("Scrolled into view.");
		}

		const pos = async () => (el
			? el.evaluate((n) => [Math.round(n.scrollLeft), Math.round(n.scrollTop), n.scrollHeight, n.clientHeight])
			: page.evaluate(() => {
				const t = document.scrollingElement ?? document.documentElement;
				return [Math.round(scrollX), Math.round(scrollY), t.scrollHeight, innerHeight];
			}));

		const step = async () => {
			if (mode === "wheel") {
				const st = bm.stateOf(page);
				let px = x ?? st.cursor.x;
				let py = y ?? st.cursor.y;
				if (el && x == null) {
					const b = await el.boundingBox();
					if (b) [px, py] = [b.x + b.width / 2, b.y + b.height / 2];
				}
				if (px == null) [px, py] = await page.evaluate(() => [innerWidth / 2, innerHeight / 2]);
				await moveCursor(bm, page, px, py);
				const total = to === "top" ? -1e6 : to === "bottom" ? 1e6 : (dy ?? (await page.evaluate(() => innerHeight * 0.8)));
				const totalX = to === "left" ? -1e6 : to === "right" ? 1e6 : dx;
				const n = Math.abs(total) >= 1e6 || Math.abs(totalX) >= 1e6 ? 40 : 6;
				for (let i = 0; i < n; i++) {
					await page.mouse.wheel({ deltaX: Math.abs(totalX) >= 1e6 ? Math.sign(totalX) * 2000 : totalX / n, deltaY: Math.abs(total) >= 1e6 ? Math.sign(total) * 2000 : total / n });
					await sleep(16);
				}
			} else {
				const fn = (n, a) => {
					const t = n ?? document.scrollingElement ?? document.documentElement;
					if (a.to === "top") t.scrollTo({ top: 0, behavior: "instant" });
					else if (a.to === "bottom") t.scrollTo({ top: t.scrollHeight, behavior: "instant" });
					else if (a.to === "left") t.scrollTo({ left: 0, behavior: "instant" });
					else if (a.to === "right") t.scrollTo({ left: t.scrollWidth, behavior: "instant" });
					else t.scrollBy({ left: a.dx, top: a.dy ?? (n ? n.clientHeight : innerHeight) * 0.85, behavior: "instant" });
				};
				if (el) await el.evaluate(fn, { dx, dy, to });
				else await page.evaluate(fn, null, { dx, dy, to });
			}
		};

		const found = async () => {
			if (untilSelector) {
				const h = await page.$(untilSelector);
				if (h && (await h.isIntersectingViewport())) return untilSelector;
			}
			if (untilText) {
				const hs = await page.$$(`::-p-text(${untilText})`);
				for (const h of hs) if (await h.isIntersectingViewport()) return untilText;
			}
			return null;
		};

		if (untilText || untilSelector) {
			let last = "";
			for (let i = 0; i < maxSteps; i++) {
				const f = await found();
				if (f) {
					const [sx, sy] = await pos();
					return text(`Found "${f}" after ${i} step(s). Scroll ${sx},${sy}.`);
				}
				await step();
				await sleep(250);
				const p = (await pos()).join(",");
				if (p === last && mode === "js") break;
				last = p;
			}
			const f = await found();
			const [sx, sy, h] = await pos();
			return text(f ? `Found "${f}". Scroll ${sx},${sy}.` : `Not found after ${maxSteps} steps (scroll ${sx},${sy} of ${h}).`);
		}

		await step();
		await sleep(mode === "wheel" ? 200 : 0);
		const [sx, sy, h, vh] = await pos();
		return text(`Scroll position ${sx},${sy} of height ${h} (viewport ${vh}).`);
	});

	tool("fill_form", "Set several fields at once. Text inputs are typed, selects choose by value or label, checkboxes/radios take true/false.", {
		fields: z.array(z.object({ ...elementShape, value: z.union([z.string(), z.boolean()]) })),
		tabId,
	}, async ({ fields, tabId }) => {
		const page = await bm.page(tabId);
		const done = [];
		for (const f of fields) {
			const el = await resolve(bm, page, f);
			const kind = await el.evaluate((n) => (n.tagName === "SELECT" ? "select" : n.type === "checkbox" || n.type === "radio" ? "check" : "text"));
			if (kind === "select") {
				await el.evaluate((n, v) => {
					const o = [...n.options].find((o) => o.value === v || o.text.trim() === v);
					if (!o) throw new Error(`Option ${v} not found`);
					n.value = o.value;
					n.dispatchEvent(new Event("input", { bubbles: true }));
					n.dispatchEvent(new Event("change", { bubbles: true }));
				}, String(f.value));
			} else if (kind === "check") {
				const want = f.value === true || f.value === "true";
				if ((await el.evaluate((n) => n.checked)) !== want) {
					const p = await pointFor(bm, page, f);
					await clickAt(bm, page, p.x, p.y);
				}
			} else {
				const p = await pointFor(bm, page, f).catch(() => null);
				if (p) await moveCursor(bm, page, p.x, p.y);
				await el.focus();
				await el.evaluate((n) => {
					n.value = "";
					n.dispatchEvent(new Event("input", { bubbles: true }));
				});
				await page.keyboard.type(String(f.value));
			}
			done.push(f.ref ?? f.selector);
		}
		return text(`Filled ${done.join(", ")}.`);
	});

	tool("select_option", "Choose options in a <select> by value or visible label.", { ...elementShape, values: z.array(z.string()), tabId }, async ({ ref, selector, values, tabId }) => {
		const page = await bm.page(tabId);
		const el = await resolve(bm, page, { ref, selector });
		const chosen = await el.evaluate((n, vals) => {
			const picked = [];
			for (const o of n.options) {
				const hit = vals.includes(o.value) || vals.includes(o.text.trim());
				if (n.multiple) o.selected = hit;
				else if (hit && !picked.length) n.value = o.value;
				if (hit) picked.push(o.text.trim());
			}
			n.dispatchEvent(new Event("input", { bubbles: true }));
			n.dispatchEvent(new Event("change", { bubbles: true }));
			return picked;
		}, values);
		if (!chosen.length) throw new Error("None of the values matched an option.");
		return text(`Selected ${chosen.join(", ")}.`);
	});

	tool("upload_file", "Set files on an <input type=file>.", { ...elementShape, paths: z.array(z.string()), tabId }, async ({ ref, selector, paths, tabId }) => {
		const page = await bm.page(tabId);
		const el = await resolve(bm, page, { ref, selector });
		for (const p of paths) if (!fs.existsSync(p)) throw new Error(`File not found: ${p}`);
		await el.uploadFile(...paths.map((p) => path.resolve(p)));
		return text(`Attached ${paths.length} file(s).`);
	});
}
