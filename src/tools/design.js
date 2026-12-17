import { z } from "zod";
import { ov } from "../overlay-client.js";
import { decodePng, hex } from "../png.js";
import { elementAtPoint, highlightItems, rectFor, resolve, scrollOffset, tabId, targetObject, text } from "./common.js";
import { capture, regionShape } from "./screenshot.js";

const EDGES = ["left", "right", "top", "bottom", "centerX", "centerY"];

const edgesOf = (b) => ({ left: b.x, right: b.x + b.width, top: b.y, bottom: b.y + b.height, centerX: b.x + b.width / 2, centerY: b.y + b.height / 2 });
const round = (v) => Math.round(v * 10) / 10;

/** Expand targets (and an optional selectorAll) into [{ name, handle?, box }]. */
async function collect(bm, page, targets = [], selectorAll, limit = 50) {
	const out = [];
	for (const t of targets) {
		const handle = t.ref || t.selector ? await resolve(bm, page, t) : null;
		const box = handle ? await handle.boundingBox() : await rectFor(bm, page, t);
		if (box) out.push({ name: t.ref ?? t.selector ?? `${t.x},${t.y}`, handle, box });
	}
	if (selectorAll) {
		const hs = await page.$$(selectorAll);
		for (const [i, h] of hs.slice(0, limit).entries()) {
			const box = await h.boundingBox();
			if (box) out.push({ name: `${selectorAll}[${i}]`, handle: h, box });
		}
	}
	return out;
}

export function register(tool, bm) {
	tool("highlight", "Draw highlight boxes on elements or regions (they follow scrolling). boxModel shows DevTools-style margin/border/padding/content. Cleared with overlay clear.", {
		targets: z.array(targetObject).optional(),
		selectorAll: z.string().optional().describe("Highlight every match (up to 50)"),
		region: regionShape.optional().describe("Viewport rectangle"),
		color: z.string().optional(),
		label: z.string().optional().describe("Custom label (default: tag and size)"),
		boxModel: z.boolean().optional(),
		append: z.boolean().optional().describe("Keep existing highlights"),
		tabId,
	}, async ({ targets, selectorAll, region, color, label, boxModel, append, tabId }) => {
		const page = await bm.page(tabId);
		const found = await collect(bm, page, targets, selectorAll);
		const entries = found.map((f) => (f.handle ? { handle: f.handle, color, label, boxModel } : { rect: f.box, color, label: label ?? f.name }));
		if (region) entries.push({ rect: region, color, label: label ?? `${region.width}×${region.height}` });
		const { items, handles } = await highlightItems(page, entries);
		const n = await ov(page, "setHighlights", [items, !!append], handles);
		return text({ highlighted: items.length, total: n, boxes: found.map((f) => ({ name: f.name, x: round(f.box.x), y: round(f.box.y), width: round(f.box.width), height: round(f.box.height) })) });
	});

	tool("guides", "Draw alignment guide lines: at given x/y positions, or along chosen edges of elements (left, right, top, bottom, centerX, centerY). Lines span the viewport and follow scrolling.", {
		x: z.array(z.number()).optional().describe("Vertical lines at these viewport x positions"),
		y: z.array(z.number()).optional().describe("Horizontal lines at these viewport y positions"),
		targets: z.array(targetObject).optional(),
		edges: z.array(z.enum(EDGES)).optional().describe("Edges to draw for each target (default left,right,top,bottom)"),
		color: z.string().optional(),
		dashed: z.boolean().optional(),
		append: z.boolean().optional(),
		tabId,
	}, async ({ x = [], y = [], targets, edges = ["left", "right", "top", "bottom"], color = "#06b6d4", dashed, append, tabId }) => {
		const page = await bm.page(tabId);
		const s = await scrollOffset(page);
		const list = [];
		for (const v of x) list.push({ axis: "x", pos: v + s.x, color, dashed, label: `x ${round(v)}` });
		for (const v of y) list.push({ axis: "y", pos: v + s.y, color, dashed, label: `y ${round(v)}` });
		const found = await collect(bm, page, targets);
		for (const f of found) {
			const e = edgesOf(f.box);
			for (const k of edges) {
				const axis = ["left", "right", "centerX"].includes(k) ? "x" : "y";
				list.push({ axis, pos: e[k] + (axis === "x" ? s.x : s.y), color, dashed: dashed ?? k.startsWith("center"), label: `${f.name} ${k} ${round(e[k])}` });
			}
		}
		const n = await ov(page, "setGuides", [list, !!append]);
		return text(`Drew ${list.length} guide(s) (${n} total).`);
	});

	tool("overlay", "Design overlays on the page: rulers along the top/left edges, a pixel grid, a crosshair at the cursor, outlines around every element. Also clears drawings or hides the whole overlay. Modes survive navigation.", {
		ruler: z.boolean().optional(),
		grid: z.union([z.boolean(), z.object({ size: z.number().optional(), color: z.string().optional(), major: z.number().int().optional().describe("Every Nth line darker (default 5)"), anchor: z.enum(["document", "viewport"]).optional() })]).optional(),
		crosshair: z.boolean().optional(),
		outlines: z.boolean().optional().describe("Outline every element (layout debugging)"),
		clear: z.array(z.enum(["all", "highlights", "guides", "lines", "marks", "grid", "ruler", "crosshair", "outlines", "css"])).optional(),
		hidden: z.boolean().optional().describe("Hide or show the whole overlay"),
		tabId,
	}, async ({ ruler, grid, crosshair, outlines, clear, hidden, tabId }) => {
		const page = await bm.page(tabId);
		const m = bm.stateOf(page).modes;
		if (clear) {
			const kinds = clear.includes("all") ? [] : clear;
			await ov(page, "clear", [kinds]);
			for (const k of clear.includes("all") ? ["grid", "ruler", "crosshair", "outlines", "css"] : clear) delete m[k];
		}
		if (ruler != null) {
			m.ruler = ruler;
			await ov(page, "setRuler", [ruler]);
		}
		if (grid != null) {
			const g = grid === false ? null : { size: 8, color: "rgba(0,120,255,.12)", major: 5, majorColor: "rgba(0,120,255,.28)", anchor: "document", ...(grid === true ? {} : grid) };
			if (g && grid !== true && grid.color && !grid.majorColor) g.majorColor = grid.color;
			m.grid = g;
			await ov(page, "setGrid", [g]);
		}
		if (crosshair != null) {
			m.crosshair = crosshair;
			bm.cursorSettings.crosshair = crosshair;
			await ov(page, "setCrosshair", [crosshair]);
		}
		if (outlines != null) {
			m.outlines = outlines;
			await ov(page, "setOutlines", [outlines]);
		}
		if (hidden != null) await ov(page, "hide", [hidden, false]);
		return text(await ov(page, "state"));
	});

	tool("measure", "Measure between two elements or points: gaps, edge offsets, centre distance. Draws dimension lines on the page.", {
		a: targetObject,
		b: targetObject,
		draw: z.boolean().optional().describe("Default true"),
		tabId,
	}, async ({ a, b, draw = true, tabId }) => {
		const page = await bm.page(tabId);
		const [A] = await collect(bm, page, [a]);
		const [B] = await collect(bm, page, [b]);
		if (!A || !B) throw new Error("Could not locate both targets.");
		const ea = edgesOf(A.box);
		const eb = edgesOf(B.box);
		const gapX = eb.left >= ea.right ? eb.left - ea.right : ea.left >= eb.right ? ea.left - eb.right : -Math.min(ea.right, eb.right) + Math.max(ea.left, eb.left);
		const gapY = eb.top >= ea.bottom ? eb.top - ea.bottom : ea.top >= eb.bottom ? ea.top - eb.bottom : -Math.min(ea.bottom, eb.bottom) + Math.max(ea.top, eb.top);
		const result = {
			a: { name: A.name, x: round(A.box.x), y: round(A.box.y), width: round(A.box.width), height: round(A.box.height) },
			b: { name: B.name, x: round(B.box.x), y: round(B.box.y), width: round(B.box.width), height: round(B.box.height) },
			horizontalGap: round(gapX),
			verticalGap: round(gapY),
			overlap: gapX < 0 && gapY < 0,
			edgeDelta: Object.fromEntries(EDGES.map((k) => [k, round(eb[k] - ea[k])])),
			centerDistance: round(Math.hypot(eb.centerX - ea.centerX, eb.centerY - ea.centerY)),
			sizeDelta: { width: round(B.box.width - A.box.width), height: round(B.box.height - A.box.height) },
		};
		if (draw) {
			const s = await scrollOffset(page);
			const lines = [];
			if (gapX > 0) {
				const y = (Math.max(ea.top, eb.top) + Math.min(ea.bottom, eb.bottom)) / 2;
				const yy = Math.max(ea.top, eb.top) < Math.min(ea.bottom, eb.bottom) ? y : ea.centerY;
				const [x1, x2] = eb.left >= ea.right ? [ea.right, eb.left] : [eb.right, ea.left];
				lines.push({ x1: x1 + s.x, y1: yy + s.y, x2: x2 + s.x, y2: yy + s.y, label: `${round(gapX)}px`, caps: true, color: "#ef4444" });
			}
			if (gapY > 0) {
				const x = Math.max(ea.left, eb.left) < Math.min(ea.right, eb.right) ? (Math.max(ea.left, eb.left) + Math.min(ea.right, eb.right)) / 2 : ea.centerX;
				const [y1, y2] = eb.top >= ea.bottom ? [ea.bottom, eb.top] : [eb.bottom, ea.top];
				lines.push({ x1: x + s.x, y1: y1 + s.y, x2: x + s.x, y2: y2 + s.y, label: `${round(gapY)}px`, caps: true, color: "#ef4444" });
			}
			if (!lines.length) lines.push({ x1: ea.centerX + s.x, y1: ea.centerY + s.y, x2: eb.centerX + s.x, y2: eb.centerY + s.y, label: `${result.centerDistance}px`, dashed: true, color: "#ef4444" });
			await ov(page, "setLines", [lines, true]);
			const { items, handles } = await highlightItems(page, [A, B].map((f, i) => (f.handle ? { handle: f.handle, color: i ? "#8b5cf6" : "#3b82f6" } : { rect: f.box, color: i ? "#8b5cf6" : "#3b82f6", label: f.name })));
			await ov(page, "setHighlights", [items, true], handles);
		}
		return text(result);
	});

	tool("align_check", "Check how a set of elements line up. Reports each edge (left, right, top, bottom, centres), groups that align within tolerance, and near misses (off by a few px, usually a design bug). Draws green guides for aligned edges and red for near misses.", {
		targets: z.array(targetObject).optional(),
		selectorAll: z.string().optional().describe("Check every match (up to 50)"),
		tolerance: z.number().optional().describe("px counted as aligned (default 0.5)"),
		nearMiss: z.number().optional().describe("px counted as a near miss (default 4)"),
		draw: z.boolean().optional().describe("Default true"),
		tabId,
	}, async ({ targets, selectorAll, tolerance = 0.5, nearMiss = 4, draw = true, tabId }) => {
		const page = await bm.page(tabId);
		const found = await collect(bm, page, targets, selectorAll);
		if (found.length < 2) throw new Error("Need at least two elements.");
		const aligned = [];
		const misses = [];
		for (const k of EDGES) {
			const vals = found.map((f) => ({ name: f.name, v: edgesOf(f.box)[k] })).sort((p, q) => p.v - q.v);
			const used = new Set();
			for (let i = 0; i < vals.length; i++) {
				if (used.has(i)) continue;
				const group = [vals[i]];
				for (let j = i + 1; j < vals.length && vals[j].v - vals[i].v <= tolerance; j++) {
					group.push(vals[j]);
					used.add(j);
				}
				if (group.length > 1) aligned.push({ edge: k, at: round(group[0].v), members: group.map((g) => g.name) });
			}
			for (let i = 0; i < vals.length; i++) {
				for (let j = i + 1; j < vals.length; j++) {
					const d = vals[j].v - vals[i].v;
					if (d > tolerance && d <= nearMiss) misses.push({ edge: k, off: round(d), a: `${vals[i].name} @${round(vals[i].v)}`, b: `${vals[j].name} @${round(vals[j].v)}` });
				}
			}
		}
		const gaps = {};
		for (const axis of ["x", "y"]) {
			const sorted = [...found].sort((p, q) => (axis === "x" ? p.box.x - q.box.x : p.box.y - q.box.y));
			gaps[axis] = sorted.slice(1).map((f, i) => {
				const prev = sorted[i].box;
				return round(axis === "x" ? f.box.x - (prev.x + prev.width) : f.box.y - (prev.y + prev.height));
			});
		}
		if (draw) {
			const s = await scrollOffset(page);
			const guides = [];
			for (const g of aligned) {
				const axis = ["left", "right", "centerX"].includes(g.edge) ? "x" : "y";
				guides.push({ axis, pos: g.at + (axis === "x" ? s.x : s.y), color: "#10b981", label: `${g.edge} ${g.at} (${g.members.length})` });
			}
			for (const m of misses) {
				const axis = ["left", "right", "centerX"].includes(m.edge) ? "x" : "y";
				const v = parseFloat(m.a.split("@")[1]);
				guides.push({ axis, pos: v + (axis === "x" ? s.x : s.y), color: "#ef4444", dashed: true, label: `${m.edge} off ${m.off}px` });
			}
			await ov(page, "setGuides", [guides, false]);
			const { items, handles } = await highlightItems(page, found.map((f) => (f.handle ? { handle: f.handle, color: "#3b82f6", label: f.name } : { rect: f.box, color: "#3b82f6", label: f.name })));
			await ov(page, "setHighlights", [items, false], handles);
		}
		return text({
			elements: found.map((f) => ({ name: f.name, ...Object.fromEntries(Object.entries(edgesOf(f.box)).map(([k, v]) => [k, round(v)])), width: round(f.box.width), height: round(f.box.height) })),
			aligned,
			nearMisses: misses,
			gapsBetweenNeighbours: gaps,
		});
	});

	tool("pick_color", "Colour picker: sample rendered pixels at a point (or average a region) and report hex/rgba, the most common colours, and the CSS colours of the element there.", {
		x: z.number().optional(),
		y: z.number().optional(),
		region: regionShape.optional(),
		radius: z.number().int().optional().describe("Sample a (2r+1)² square around x,y (default 0)"),
		tabId,
	}, async ({ x, y, region, radius = 0, tabId }) => {
		const page = await bm.page(tabId);
		const area = region ?? { x: x - radius, y: y - radius, width: radius * 2 + 1, height: radius * 2 + 1 };
		if (area.x == null || Number.isNaN(area.x)) throw new Error("Give x,y or region.");
		const shot = await capture(bm, page, { region: area, format: "png", overlay: false });
		const img = decodePng(shot.buffer);
		let r = 0, g = 0, b = 0;
		const counts = new Map();
		const n = img.width * img.height;
		for (let i = 0; i < n; i++) {
			const o = i * 4;
			r += img.data[o];
			g += img.data[o + 1];
			b += img.data[o + 2];
			const key = hex(img.data[o], img.data[o + 1], img.data[o + 2]);
			counts.set(key, (counts.get(key) ?? 0) + 1);
		}
		const ci = (Math.floor(img.height / 2) * img.width + Math.floor(img.width / 2)) * 4;
		const center = [img.data[ci], img.data[ci + 1], img.data[ci + 2]];
		const result = {
			center: { hex: hex(...center), rgb: `rgb(${center.join(", ")})` },
			average: hex(Math.round(r / n), Math.round(g / n), Math.round(b / n)),
			top: [...counts.entries()].sort((p, q) => q[1] - p[1]).slice(0, 6).map(([c, k]) => ({ color: c, share: `${Math.round((k / n) * 1000) / 10}%` })),
			sampledPixels: n,
		};
		const px = x ?? area.x + area.width / 2;
		const py = y ?? area.y + area.height / 2;
		const el = await elementAtPoint(page, px, py);
		if (el) {
			result.element = await el.evaluate((e) => {
				const cs = getComputedStyle(e);
				return { tag: e.tagName.toLowerCase() + (e.id ? "#" + e.id : ""), color: cs.color, backgroundColor: cs.backgroundColor, borderColor: cs.borderTopColor };
			});
		}
		return text(result);
	});

	tool("inject_css", "Add or remove a named stylesheet on the page (works on strict-CSP sites). persist re-applies it after navigation in this tab.", {
		id: z.string(),
		css: z.string().optional().describe("Omit to remove the stylesheet"),
		persist: z.boolean().optional(),
		tabId,
	}, async ({ id, css, persist, tabId }) => {
		const page = await bm.page(tabId);
		const m = bm.stateOf(page).modes;
		m.css ??= {};
		if (css == null) delete m.css[id];
		else if (persist) m.css[id] = css;
		const ids = await ov(page, "css", [id, css ?? null]);
		return text(`Stylesheets: ${ids.join(", ") || "(none)"}${persist ? " (persisted)" : ""}.`);
	});
}
