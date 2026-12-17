import { overlayRuntime } from "./overlay.js";

/** Call an overlay API method in the tab's top frame, installing the overlay first if needed. */
export function ov(page, name, args = [], handles = []) {
	return page.evaluate(overlayRuntime, { name, args }, ...handles);
}

/** Quiet variant for cosmetic updates (cursor), never throws. */
export function ovQuiet(page, name, args = [], handles = []) {
	return ov(page, name, args, handles).catch(() => null);
}

/** Re-apply the cursor and persistent overlay modes after a navigation. */
export async function restoreOverlay(bm, page) {
	const st = bm.stateOf(page);
	const cs = bm.cursorSettings;
	const m = st.modes;
	const any = (cs.visible && st.cursor.x != null) || m.ruler || m.grid || m.crosshair || m.outlines || (m.css && Object.keys(m.css).length);
	if (!any) return;
	if (cs.visible && st.cursor.x != null) await ovQuiet(page, "setCursor", [{ x: st.cursor.x, y: st.cursor.y, visible: true, color: cs.color }]);
	if (m.ruler) await ovQuiet(page, "setRuler", [true]);
	if (m.grid) await ovQuiet(page, "setGrid", [m.grid]);
	if (m.crosshair) await ovQuiet(page, "setCrosshair", [true]);
	if (m.outlines) await ovQuiet(page, "setOutlines", [true]);
	for (const [id, css] of Object.entries(m.css ?? {})) await ovQuiet(page, "css", [id, css]);
}
