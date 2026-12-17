/**
 * In-page overlay runtime. Installed on demand into the top frame of a tab.
 * Everything is drawn inside a closed shadow root with pointer-events off, so
 * it never intercepts input, and it is built with CSSOM only so strict CSP and
 * Trusted Types pages accept it.
 *
 * Called as overlayRuntime({ name, args }, ...elementHandles).
 */
export function overlayRuntime(call, ...handles) {
	const w = window;
	if (!w.__mcpOverlay) {
		const PALETTE = ["#3b82f6", "#ef4444", "#10b981", "#f59e0b", "#8b5cf6", "#ec4899", "#14b8a6", "#f97316"];
		const S = {
			cursor: { x: -100, y: -100, visible: false, pressed: false, color: "#ff3b6b" },
			highlights: [],
			guides: [],
			lines: [],
			marks: [],
			grid: null,
			ruler: false,
			crosshair: false,
			hidden: false,
			cursorHidden: false,
			outlineSheet: null,
			sheets: {},
			lastSig: "",
		};

		const host = document.createElement("mcp-overlay");
		host.style.cssText = "all:initial;position:fixed;left:0;top:0;width:0;height:0;overflow:visible;pointer-events:none;z-index:2147483647;display:block;";
		const root = host.attachShadow({ mode: "closed" });
		const mk = (tag, parent, css, txt) => {
			const e = document.createElement(tag);
			if (css) e.style.cssText = css;
			if (txt != null) e.textContent = txt;
			parent.appendChild(e);
			return e;
		};
		const layerCss = "position:fixed;left:0;top:0;width:0;height:0;overflow:visible;pointer-events:none;";
		const L = {};
		for (const k of ["grid", "hl", "marks", "guides", "lines", "ruler", "cross", "cursor"]) L[k] = mk("div", root, layerCss);

		const mount = () => {
			if (!host.isConnected) (document.documentElement || document).appendChild(host);
		};

		// ---------- cursor ----------
		const SVGNS = "http://www.w3.org/2000/svg";
		const cur = mk("div", L.cursor, "position:fixed;left:0;top:0;width:24px;height:28px;transform:translate(-100px,-100px);transition:none;will-change:transform;display:none;");
		const svg = document.createElementNS(SVGNS, "svg");
		svg.setAttribute("width", "24");
		svg.setAttribute("height", "28");
		svg.setAttribute("viewBox", "0 0 24 28");
		const arrow = document.createElementNS(SVGNS, "path");
		arrow.setAttribute("d", "M2 2 L2 21 L7 16.2 L10.6 24 L14 22.5 L10.5 14.8 L17.5 14.8 Z");
		arrow.setAttribute("stroke", "#fff");
		arrow.setAttribute("stroke-width", "1.6");
		arrow.setAttribute("stroke-linejoin", "round");
		svg.appendChild(arrow);
		cur.appendChild(svg);
		svg.style.cssText = "filter:drop-shadow(0 1px 2px rgba(0,0,0,.45));transform-origin:2px 2px;";

		const drawCursor = () => {
			const c = S.cursor;
			arrow.setAttribute("fill", c.color);
			cur.style.display = c.visible && !S.cursorHidden ? "block" : "none";
			cur.style.transform = `translate(${c.x - 2}px,${c.y - 2}px)`;
			svg.style.transform = c.pressed ? "scale(.82)" : "none";
		};

		const ripple = (x, y, color) => {
			const r = mk("div", L.cursor, `position:fixed;left:${x - 14}px;top:${y - 14}px;width:28px;height:28px;border-radius:50%;border:2px solid ${color || S.cursor.color};box-sizing:border-box;`);
			const a = r.animate([{ transform: "scale(.3)", opacity: 1 }, { transform: "scale(1.6)", opacity: 0 }], { duration: 450, easing: "ease-out" });
			a.onfinish = () => r.remove();
		};

		// ---------- geometry helpers ----------
		const sx = () => w.scrollX;
		const sy = () => w.scrollY;
		const label = (parent, x, y, text, bg) => {
			const el = mk("div", parent, `position:fixed;left:${x}px;top:${y}px;font:11px/1.35 ui-monospace,Consolas,monospace;color:#fff;background:${bg || "rgba(17,24,39,.88)"};padding:1px 5px;border-radius:3px;white-space:nowrap;`, text);
			return el;
		};
		const rectCss = (r, extra) => `position:fixed;left:${r.x}px;top:${r.y}px;width:${Math.max(0, r.w)}px;height:${Math.max(0, r.h)}px;box-sizing:border-box;${extra || ""}`;
		const px = (v) => parseFloat(v) || 0;

		const liveBoxModel = (el) => {
			const b = el.getBoundingClientRect();
			const cs = getComputedStyle(el);
			const border = { x: b.left, y: b.top, w: b.width, h: b.height };
			const margin = { x: b.left - px(cs.marginLeft), y: b.top - px(cs.marginTop), w: b.width + px(cs.marginLeft) + px(cs.marginRight), h: b.height + px(cs.marginTop) + px(cs.marginBottom) };
			const padding = { x: b.left + px(cs.borderLeftWidth), y: b.top + px(cs.borderTopWidth), w: b.width - px(cs.borderLeftWidth) - px(cs.borderRightWidth), h: b.height - px(cs.borderTopWidth) - px(cs.borderBottomWidth) };
			const content = { x: padding.x + px(cs.paddingLeft), y: padding.y + px(cs.paddingTop), w: padding.w - px(cs.paddingLeft) - px(cs.paddingRight), h: padding.h - px(cs.paddingTop) - px(cs.paddingBottom) };
			return { margin, border, padding, content };
		};
		const describeEl = (el) => {
			let s = el.tagName.toLowerCase();
			if (el.id) s += "#" + el.id;
			const cls = typeof el.className === "string" ? el.className.trim().split(/\s+/).filter(Boolean).slice(0, 2) : [];
			if (cls.length) s += "." + cls.join(".");
			return s;
		};
		const fromDoc = (r) => ({ x: r.x - sx(), y: r.y - sy(), w: r.w, h: r.h });

		// ---------- render ----------
		const clear = (layer) => {
			while (layer.firstChild) layer.firstChild.remove();
		};

		const renderHighlights = () => {
			clear(L.hl);
			S.highlights = S.highlights.filter((h) => !h.el || h.el.isConnected);
			for (const h of S.highlights) {
				let bm;
				let border;
				if (h.el) {
					bm = liveBoxModel(h.el);
					border = bm.border;
				} else {
					border = fromDoc(h.doc);
					bm = h.docBox ? Object.fromEntries(Object.entries(h.docBox).map(([k, v]) => [k, fromDoc(v)])) : null;
				}
				if (h.boxModel && bm) {
					mk("div", L.hl, rectCss(bm.margin, "background:rgba(246,178,107,.55);"));
					mk("div", L.hl, rectCss(bm.border, "background:rgba(255,229,153,.6);"));
					mk("div", L.hl, rectCss(bm.padding, "background:rgba(147,196,125,.55);"));
					mk("div", L.hl, rectCss(bm.content, "background:rgba(111,168,220,.6);"));
				} else {
					mk("div", L.hl, rectCss(border, `border:2px solid ${h.color};background:${h.color}22;`));
				}
				const text = h.label ?? `${h.el ? describeEl(h.el) : "region"}  ${Math.round(border.w)}×${Math.round(border.h)}`;
				if (text) label(L.hl, border.x, border.y >= 18 ? border.y - 18 : border.y + border.h + 2, text, h.boxModel ? null : h.color);
			}
		};

		const renderMarks = () => {
			clear(L.marks);
			for (const m of S.marks) {
				if (!m.el.isConnected) continue;
				const r = m.el.getBoundingClientRect();
				if (r.width === 0 || r.bottom < 0 || r.right < 0 || r.top > innerHeight || r.left > innerWidth) continue;
				mk("div", L.marks, rectCss({ x: r.left, y: r.top, w: r.width, h: r.height }, `border:1.5px solid ${m.color};`));
				label(L.marks, Math.max(0, r.left), r.top >= 16 ? r.top - 16 : r.top, m.text, m.color);
			}
		};

		const renderGuides = () => {
			clear(L.guides);
			for (const g of S.guides) {
				if (g.axis === "x") {
					const x = g.pos - (g.fixed ? 0 : sx());
					mk("div", L.guides, `position:fixed;left:${x}px;top:0;width:0;height:100vh;border-left:1px ${g.dashed ? "dashed" : "solid"} ${g.color};`);
					if (g.label) label(L.guides, x + 3, 20 + (g.row || 0) * 16, g.label, g.color);
				} else {
					const y = g.pos - (g.fixed ? 0 : sy());
					mk("div", L.guides, `position:fixed;left:0;top:${y}px;width:100vw;height:0;border-top:1px ${g.dashed ? "dashed" : "solid"} ${g.color};`);
					if (g.label) label(L.guides, 20 + (g.row || 0) * 60, y + 2, g.label, g.color);
				}
			}
		};

		const renderLines = () => {
			clear(L.lines);
			if (!S.lines.length) return;
			const s = document.createElementNS(SVGNS, "svg");
			s.setAttribute("width", String(innerWidth));
			s.setAttribute("height", String(innerHeight));
			s.style.cssText = "position:fixed;left:0;top:0;overflow:visible;";
			for (const l of S.lines) {
				const ln = document.createElementNS(SVGNS, "line");
				const x1 = l.x1 - sx(), y1 = l.y1 - sy(), x2 = l.x2 - sx(), y2 = l.y2 - sy();
				ln.setAttribute("x1", x1);
				ln.setAttribute("y1", y1);
				ln.setAttribute("x2", x2);
				ln.setAttribute("y2", y2);
				ln.setAttribute("stroke", l.color || "#ef4444");
				ln.setAttribute("stroke-width", "1.5");
				if (l.dashed) ln.setAttribute("stroke-dasharray", "4 3");
				s.appendChild(ln);
				if (l.caps) {
					const horizontal = Math.abs(y2 - y1) < Math.abs(x2 - x1);
					for (const [cx, cy] of [[x1, y1], [x2, y2]]) {
						const cap = document.createElementNS(SVGNS, "line");
						cap.setAttribute("x1", horizontal ? cx : cx - 4);
						cap.setAttribute("x2", horizontal ? cx : cx + 4);
						cap.setAttribute("y1", horizontal ? cy - 4 : cy);
						cap.setAttribute("y2", horizontal ? cy + 4 : cy);
						cap.setAttribute("stroke", l.color || "#ef4444");
						cap.setAttribute("stroke-width", "1.5");
						s.appendChild(cap);
					}
				}
			}
			L.lines.appendChild(s);
			for (const l of S.lines) if (l.label) label(L.lines, (l.x1 + l.x2) / 2 - sx() + 4, (l.y1 + l.y2) / 2 - sy() - 8, l.label, l.color || "#ef4444");
		};

		const renderGrid = () => {
			clear(L.grid);
			const g = S.grid;
			if (!g) return;
			const n = g.size;
			const ox = g.anchor === "viewport" ? 0 : -(sx() % n);
			const oy = g.anchor === "viewport" ? 0 : -(sy() % n);
			mk("div", L.grid, `position:fixed;left:0;top:0;width:100vw;height:100vh;background-image:linear-gradient(to right, ${g.color} 1px, transparent 1px),linear-gradient(to bottom, ${g.color} 1px, transparent 1px);background-size:${n}px ${n}px;background-position:${ox}px ${oy}px;`);
			if (g.major) {
				const m = n * g.major;
				const mx = g.anchor === "viewport" ? 0 : -(sx() % m);
				const my = g.anchor === "viewport" ? 0 : -(sy() % m);
				mk("div", L.grid, `position:fixed;left:0;top:0;width:100vw;height:100vh;background-image:linear-gradient(to right, ${g.majorColor} 1px, transparent 1px),linear-gradient(to bottom, ${g.majorColor} 1px, transparent 1px);background-size:${m}px ${m}px;background-position:${mx}px ${my}px;`);
			}
		};

		const renderRuler = () => {
			clear(L.ruler);
			if (!S.ruler) return;
			const bg = "rgba(250,250,250,.92)";
			const tick = "rgba(60,60,60,.75)";
			const ticks = (dir) => `repeating-linear-gradient(${dir}, ${tick} 0 1px, transparent 1px 10px)`;
			mk("div", L.ruler, `position:fixed;left:18px;top:0;width:calc(100vw - 18px);height:18px;background:${bg};border-bottom:1px solid #999;`);
			mk("div", L.ruler, `position:fixed;left:18px;top:12px;width:calc(100vw - 18px);height:6px;background-image:${ticks("to right")};background-position:-18px 0;`);
			mk("div", L.ruler, `position:fixed;left:0;top:18px;width:18px;height:calc(100vh - 18px);background:${bg};border-right:1px solid #999;`);
			mk("div", L.ruler, `position:fixed;left:12px;top:18px;width:6px;height:calc(100vh - 18px);background-image:${ticks("to bottom")};background-position:0 -18px;`);
			const font = "font:9px/1 ui-monospace,Consolas,monospace;color:#333;position:fixed;";
			for (let x = 50; x < innerWidth; x += 50) {
				mk("div", L.ruler, `position:fixed;left:${x}px;top:${x % 100 ? 9 : 4}px;width:1px;height:${x % 100 ? 9 : 14}px;background:#333;`);
				if (x % 100 === 0) mk("div", L.ruler, `${font}left:${x + 2}px;top:2px;`, String(x));
			}
			for (let y = 50; y < innerHeight; y += 50) {
				mk("div", L.ruler, `position:fixed;top:${y}px;left:${y % 100 ? 9 : 4}px;height:1px;width:${y % 100 ? 9 : 14}px;background:#333;`);
				if (y % 100 === 0) mk("div", L.ruler, `${font}top:${y + 2}px;left:1px;writing-mode:vertical-rl;transform:rotate(180deg);`, String(y));
			}
			mk("div", L.ruler, `position:fixed;left:0;top:0;width:18px;height:18px;background:#e5e7eb;border-right:1px solid #999;border-bottom:1px solid #999;`);
			if (sx() || sy()) label(L.ruler, 22, 20, `scroll ${Math.round(sx())}, ${Math.round(sy())}`);
		};

		const renderCross = () => {
			clear(L.cross);
			if (!S.crosshair || !S.cursor.visible) return;
			const { x, y } = S.cursor;
			mk("div", L.cross, `position:fixed;left:0;top:${y}px;width:100vw;height:0;border-top:1px dashed rgba(255,59,107,.8);`);
			mk("div", L.cross, `position:fixed;left:${x}px;top:0;width:0;height:100vh;border-left:1px dashed rgba(255,59,107,.8);`);
			label(L.cross, x + 14, y + 16, `${Math.round(x)}, ${Math.round(y)}`, "rgba(255,59,107,.92)");
		};

		const renderAll = () => {
			mount();
			renderGrid();
			renderHighlights();
			renderMarks();
			renderGuides();
			renderLines();
			renderRuler();
			renderCross();
			drawCursor();
			if (isBusy()) schedule();
		};

		const signature = () => {
			let s = `${sx()},${sy()},${innerWidth},${innerHeight},${S.cursor.x},${S.cursor.y}`;
			for (const h of S.highlights) if (h.el) {
				const r = h.el.getBoundingClientRect();
				s += `|${r.left},${r.top},${r.width},${r.height}`;
			}
			for (const m of S.marks) {
				const r = m.el.getBoundingClientRect();
				s += `|${r.left},${r.top},${r.width}`;
			}
			return s;
		};

		let dirty = true;
		let scheduled = false;
		const isBusy = () => !!(S.highlights.length || S.marks.length || S.guides.length || S.lines.length || S.grid || S.ruler || S.crosshair);
		// Frames are only requested while something tracks the page. A permanent rAF loop
		// leaves background tabs stuck at about one frame a second after scroll gestures.
		const schedule = () => {
			if (scheduled) return;
			scheduled = true;
			requestAnimationFrame(tick);
		};
		const tick = () => {
			scheduled = false;
			mount();
			host.style.display = S.hidden ? "none" : "block";
			const busy = isBusy();
			if (busy) {
				const sig = signature();
				if (dirty || sig !== S.lastSig) {
					S.lastSig = sig;
					renderAll();
					dirty = false;
				}
				schedule();
			} else if (dirty) {
				renderAll();
				dirty = false;
			}
		};

		const sheet = (css) => {
			const s = new CSSStyleSheet();
			s.replaceSync(css);
			return s;
		};
		const setSheets = () => {
			const ours = new Set(Object.values(S.sheets).concat(S.outlineSheet ? [S.outlineSheet] : []));
			const keep = document.adoptedStyleSheets.filter((s) => !s.__mcp);
			for (const s of ours) s.__mcp = true;
			document.adoptedStyleSheets = [...keep, ...ours];
		};

		let colorIdx = 0;
		const nextColor = () => PALETTE[colorIdx++ % PALETTE.length];

		w.__mcpOverlay = {
			setCursor(o) {
				Object.assign(S.cursor, o);
				drawCursor();
				if (S.crosshair) renderCross();
				return S.cursor;
			},
			ripple(x, y, color) {
				ripple(x, y, color);
			},
			setHighlights(items, append, els) {
				if (!append) S.highlights = [];
				for (const it of items) {
					S.highlights.push({
						el: it.h != null ? els[it.h] : null,
						doc: it.doc,
						docBox: it.docBox,
						color: it.color || nextColor(),
						label: it.label,
						boxModel: !!it.boxModel,
					});
				}
				renderAll();
				return S.highlights.length;
			},
			setGuides(list, append) {
				if (!append) S.guides = [];
				S.guides.push(...list);
				renderAll();
				return S.guides.length;
			},
			setLines(list, append) {
				if (!append) S.lines = [];
				S.lines.push(...list);
				renderAll();
				return S.lines.length;
			},
			markRefs(on) {
				S.marks = [];
				if (on) {
					let i = 0;
					for (const el of document.querySelectorAll("[data-mcp-ref]")) {
						const r = el.getBoundingClientRect();
						if (r.width === 0 || r.bottom < 0 || r.right < 0 || r.top > innerHeight || r.left > innerWidth) continue;
						S.marks.push({ el, text: "e" + el.getAttribute("data-mcp-ref"), color: PALETTE[i++ % PALETTE.length] });
					}
				}
				renderAll();
				return S.marks.length;
			},
			setGrid(g) {
				S.grid = g;
				renderAll();
			},
			setRuler(on) {
				S.ruler = !!on;
				renderAll();
			},
			setCrosshair(on) {
				S.crosshair = !!on;
				renderAll();
			},
			setOutlines(on) {
				S.outlineSheet = on ? sheet("*:not(mcp-overlay){outline:1px solid rgba(255,0,110,.45)!important;outline-offset:-1px!important}") : null;
				setSheets();
			},
			css(id, text) {
				if (text == null) delete S.sheets[id];
				else S.sheets[id] = sheet(text);
				setSheets();
				return Object.keys(S.sheets);
			},
			hide(all, cursorOnly) {
				S.hidden = !!all;
				S.cursorHidden = !!cursorOnly;
				host.style.display = S.hidden ? "none" : "block";
				drawCursor();
			},
			clear(kinds) {
				const k = new Set(kinds && kinds.length ? kinds : ["highlights", "guides", "lines", "marks", "grid", "ruler", "crosshair", "outlines", "css"]);
				if (k.has("highlights")) S.highlights = [];
				if (k.has("guides")) S.guides = [];
				if (k.has("lines")) S.lines = [];
				if (k.has("marks")) S.marks = [];
				if (k.has("grid")) S.grid = null;
				if (k.has("ruler")) S.ruler = false;
				if (k.has("crosshair")) S.crosshair = false;
				if (k.has("outlines")) S.outlineSheet = null;
				if (k.has("css")) S.sheets = {};
				setSheets();
				renderAll();
			},
			flush() {
				renderAll();
				dirty = false;
			},
			state() {
				return {
					cursor: S.cursor,
					highlights: S.highlights.length,
					guides: S.guides.length,
					lines: S.lines.length,
					grid: S.grid,
					ruler: S.ruler,
					crosshair: S.crosshair,
					outlines: !!S.outlineSheet,
					css: Object.keys(S.sheets),
				};
			},
		};

		mount();
		schedule();
		addEventListener("scroll", () => isBusy() && schedule(), { capture: true, passive: true });
		addEventListener("resize", () => isBusy() && schedule(), { passive: true });
	}
	if (!call) return null;
	return w.__mcpOverlay[call.name](...(call.args || []), handles);
}
