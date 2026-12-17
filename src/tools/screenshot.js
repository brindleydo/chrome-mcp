import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { sleep } from "../browser.js";
import { config } from "../config.js";
import { ovQuiet } from "../overlay-client.js";
import { imageSize } from "../png.js";
import { snapshotInFrame } from "../snapshot.js";
import { boxFor, elementShape, resolve, scrollOffset, tabId } from "./common.js";

const MAX_W = 8000;
const MAX_H = 16000;

export const regionShape = z.object({
	x: z.number(),
	y: z.number(),
	width: z.number().positive(),
	height: z.number().positive(),
});

/** Capture helper shared with the design tools. Returns { data (base64), buffer, width, height, clip, scale }. */
/**
 * Page.captureScreenshot over this process's CDP session. In a background tab a capture
 * request sometimes waits until the next request arrives, so one that has not returned
 * within 400ms is repeated, and an image narrower than expected is taken again after a frame.
 */
async function shootAwake(bm, page, opts, expectWidth = 0) {
	const cdp = await bm.cdp(page);
	const params = { format: opts.type, captureBeyondViewport: !!opts.captureBeyondViewport, fromSurface: true };
	if (opts.quality != null && opts.type !== "png") params.quality = Math.round(opts.quality);
	if (opts.clip) params.clip = opts.clip;
	const started = Date.now();
	let last = null;
	while (Date.now() - started < 20000) {
		let result = null;
		let failure = null;
		while (result == null && Date.now() - started < 20000) {
			const attempt = cdp.send("Page.captureScreenshot", params).then((r) => (result ??= r.data), (e) => (failure ??= e));
			await Promise.race([attempt, sleep(400)]);
			if (result == null && failure) throw failure;
			if (result == null) await bm.nudge(page);
		}
		if (result == null) break;
		last = result;
		const width = imageSize(Buffer.from(result, "base64"))?.width ?? 0;
		if (!expectWidth || width >= expectWidth * 0.97) return result;
		await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))).catch(() => {});
	}
	if (last) return last;
	throw new Error("Screenshot timed out after 20s.");
}

export async function capture(bm, page, { handle, region, coords = "viewport", fullPage, scale = 1, padding = 0, format = "png", quality, overlay = true, cursor = true, labels = false }) {
	const st = bm.stateOf(page);
	if (labels) {
		await page.mainFrame().evaluate(snapshotInFrame, { prefix: "e", includeText: false, viewportOnly: true, maxTextLen: 10 }).catch(() => {});
		st.refFrames[0] = page.mainFrame();
		await ovQuiet(page, "markRefs", [true]);
	}
	if (!overlay || !cursor) await ovQuiet(page, "hide", [!overlay, !cursor]);

	try {
		let clip = null;
		let beyond = false;
		if (handle) {
			const box = await boxFor(handle);
			const s = await scrollOffset(page);
			clip = { x: box.x + s.x - padding, y: box.y + s.y - padding, width: box.width + padding * 2, height: box.height + padding * 2 };
			beyond = box.height > s.h || box.width > s.w;
		} else if (region) {
			const s = await scrollOffset(page);
			clip = coords === "document" ? { ...region } : { x: region.x + s.x, y: region.y + s.y, width: region.width, height: region.height };
			beyond = coords === "document" || region.x < 0 || region.y < 0 || region.x + region.width > s.w || region.y + region.height > s.h;
		} else if (fullPage) {
			const dims = await page.evaluate(() => ({ w: Math.max(document.documentElement.scrollWidth, document.body?.scrollWidth ?? 0), h: Math.max(document.documentElement.scrollHeight, document.body?.scrollHeight ?? 0) }));
			clip = { x: 0, y: 0, width: dims.w, height: dims.h };
			beyond = true;
		} else if (scale !== 1) {
			const s = await scrollOffset(page);
			clip = { x: s.x, y: s.y, width: s.w, height: s.h };
		}
		// Whole CSS pixels: a fractional clip can leave a background tab's capture waiting forever.
		if (clip) {
			const x = Math.max(0, Math.floor(clip.x));
			const y = Math.max(0, Math.floor(clip.y));
			clip = { x, y, width: Math.max(1, Math.ceil(clip.x + clip.width) - x), height: Math.max(1, Math.ceil(clip.y + clip.height) - y) };
		}

		let note;
		if (clip) {
			const { dpr } = await scrollOffset(page);
			const fit = Math.min(1, MAX_W / (clip.width * scale * dpr), MAX_H / (clip.height * scale * dpr));
			if (fit < 1) {
				note = `Scale reduced from ${scale} to ${(scale * fit).toFixed(3)} to stay under ${MAX_W}x${MAX_H} px.`;
				scale *= fit;
			}
		}

		const opts = { type: format, encoding: "base64", captureBeyondViewport: beyond };
		if (format !== "png") opts.quality = quality ?? 85;

		// Captured over this process's own CDP session, where clip.scale > 1 renders real extra detail.
		const s = await scrollOffset(page);
		if (scale !== 1 && !clip) clip = { x: s.x, y: s.y, width: s.w, height: s.h };
		if (clip) opts.clip = { ...clip, scale };
		const expectWidth = scale > 1 && clip ? Math.floor(clip.width * scale * s.dpr) : 0;
		const data = await shootAwake(bm, page, opts, expectWidth);
		const buffer = Buffer.from(data, "base64");
		return { data, buffer, ...(imageSize(buffer) ?? {}), clip, scale, note };
	} finally {
		if (!overlay || !cursor) await ovQuiet(page, "hide", [false, false]);
		if (labels) await ovQuiet(page, "markRefs", [false]);
	}
}

export function register(tool, bm) {
	tool("screenshot", "Capture the viewport, the full page, one element, or any region. scale > 1 renders a sharper high-resolution image of that area (e.g. scale 3 on a small region to read fine text or check pixel details). labels draws each visible element's ref on the image. Overlays (cursor, highlights, guides, ruler) are included unless turned off.", {
		...elementShape,
		region: regionShape.optional().describe("Area to capture, in viewport CSS px unless coords is document"),
		coords: z.enum(["viewport", "document"]).optional(),
		fullPage: z.boolean().optional(),
		scale: z.number().min(0.1).max(8).optional().describe("Render scale: 2–4 for high-res detail, <1 to shrink"),
		padding: z.number().optional().describe("Extra px around an element capture"),
		format: z.enum(["png", "jpeg", "webp"]).optional().describe("Default png for regions/elements, jpeg otherwise"),
		quality: z.number().min(1).max(100).optional(),
		labels: z.boolean().optional().describe("Draw ref labels (e12…) on visible elements"),
		overlay: z.boolean().optional().describe("Include overlay drawings (default true)"),
		cursor: z.boolean().optional().describe("Include the virtual cursor (default true)"),
		savePath: z.string().optional().describe("Also write the file (relative paths go to the screenshots folder)"),
		tabId,
	}, async ({ ref, selector, region, coords, fullPage, scale = 1, padding = 0, format, quality, labels, overlay = true, cursor = true, savePath, tabId }) => {
		const page = await bm.page(tabId);
		const handle = ref || selector ? await resolve(bm, page, { ref, selector }) : null;
		const fmt = format ?? (handle || region ? "png" : "jpeg");
		const shot = await capture(bm, page, { handle, region, coords, fullPage, scale, padding, format: fmt, quality, overlay, cursor, labels });
		const content = [{ type: "image", data: shot.data, mimeType: `image/${fmt}` }];
		const info = [`${shot.width ?? "?"}x${shot.height ?? "?"} px`];
		if (shot.clip) info.push(`area ${Math.round(shot.clip.x)},${Math.round(shot.clip.y)} ${Math.round(shot.clip.width)}x${Math.round(shot.clip.height)} (document px) at scale ${+shot.scale.toFixed(3)}`);
		if (shot.note) info.push(shot.note);
		if (savePath) {
			const file = path.resolve(config.screenshotDir, savePath);
			fs.mkdirSync(path.dirname(file), { recursive: true });
			fs.writeFileSync(file, shot.buffer);
			info.push(`saved ${file}`);
		}
		content.push({ type: "text", text: info.join("; ") });
		return { content };
	});
}
