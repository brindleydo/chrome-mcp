import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { config } from "../config.js";
import { tabId, text } from "./common.js";

export function register(tool, bm) {
	tool("save_pdf", "Print the page to a PDF file.", {
		path: z.string().describe("Output file; relative paths go to the downloads folder"),
		landscape: z.boolean().optional(),
		format: z.enum(["A4", "A3", "Letter", "Legal", "Tabloid"]).optional(),
		printBackground: z.boolean().optional().describe("Default true"),
		tabId,
	}, async ({ path: p, landscape, format = "A4", printBackground = true, tabId }) => {
		const page = await bm.page(tabId);
		const file = path.resolve(config.downloadDir, p);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		await page.pdf({ path: file, landscape: !!landscape, format, printBackground });
		return text(`Saved ${file}`);
	});

	tool("downloads", "Files downloaded by the browser (saved to the downloads folder).", {}, async () => {
		await bm.ensure();
		return text({ folder: config.downloadDir, downloads: bm.downloads });
	});
}
