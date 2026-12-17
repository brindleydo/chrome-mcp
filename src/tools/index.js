import * as browser from "./browser.js";
import * as design from "./design.js";
import * as devtools from "./devtools.js";
import * as emulation from "./emulation.js";
import * as files from "./files.js";
import * as input from "./input.js";
import * as network from "./network.js";
import * as read from "./read.js";
import * as screenshot from "./screenshot.js";
import * as storage from "./storage.js";
import * as tabs from "./tabs.js";

const MODULES = [browser, tabs, read, screenshot, input, design, devtools, network, storage, emulation, files];

const LOG = !/^(0|false|off|no)$/i.test(process.env.CHROME_MCP_LOG ?? "");
const COLOR = process.stderr.isTTY && !process.env.NO_COLOR;
const paint = (code, s) => (COLOR ? `\x1b[${code}m${s}\x1b[0m` : s);

function short(v, n) {
	const s = typeof v === "string" ? v : JSON.stringify(v) ?? String(v);
	return s.length > n ? s.slice(0, n - 1) + "…" : s;
}

function formatArgs(args) {
	return Object.entries(args)
		.filter(([k, v]) => k !== "tabId" && v !== undefined)
		.map(([k, v]) => `${k}=${short(v, 60)}`)
		.join(" ");
}

function summarize(result) {
	const parts = [];
	for (const c of result?.content ?? []) {
		if (c.type === "image") parts.push(`<image ${Math.round((c.data.length * 0.75) / 1024)}KB>`);
		else if (c.type === "text") parts.push(short(c.text.replace(/\s+/g, " ").trim(), 120));
	}
	return parts.join(" ");
}

/** One console entry per tool call, on stderr so the stdio protocol stream stays clean. CHROME_MCP_LOG=0 silences it. */
function logCall(name, args, ms, result) {
	if (!LOG) return;
	const time = new Date().toTimeString().slice(0, 8);
	const status = result?.isError ? paint("31", "✗") : paint("32", "✓");
	const tab = args.tabId ? paint("36", `[${args.tabId}] `) : "";
	const head = `${paint("90", time)} ${status} ${paint("1", name)} ${tab}${formatArgs(args)} ${paint("90", `(${ms}ms)`)}`;
	const out = summarize(result);
	console.error(out ? `${head}\n           ${result?.isError ? paint("31", out) : paint("90", "→ " + out)}` : head);
}

export function registerTools(server, bm) {
	const tool = (name, description, inputSchema, handler) =>
		server.registerTool(name, { description, inputSchema }, async (args) => {
			const t0 = Date.now();
			let result;
			try {
				result = await handler(args ?? {});
			} catch (e) {
				result = { isError: true, content: [{ type: "text", text: `Error: ${e?.message ?? e}` }] };
			}
			logCall(name, args ?? {}, Date.now() - t0, result);
			return result;
		});
	for (const m of MODULES) m.register(tool, bm);
}
