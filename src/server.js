#!/usr/bin/env node
import http from "node:http";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { BrowserManager } from "./browser.js";
import { config } from "./config.js";
import { registerTools } from "./tools/index.js";

const bm = new BrowserManager();

function createServer() {
	const server = new McpServer(
		{ name: "chrome-mcp", version: "3.0.0" },
		{
			instructions: [
				"Controls a dedicated Chrome profile (logins persist). Chrome starts on first use and keeps running between sessions.",
				"Start with session_create {name} (your own named tab group; several agents can work at once) and pass the returned tabId to every page tool. Tabs work in the background, never needing focus; tab_focus shows one to the user.",
				"Save the sessionId: session_resume brings the session and its tabs back after a browser, server or agent restart.",
				"Flow: navigate → browser_snapshot (refs like e12, f1e3 in iframes) → click/type/fill_form with ref → screenshot or browser_snapshot to check.",
				"Every element tool also takes a selector, and pointer tools take x,y viewport coordinates. Mouse actions move a visible virtual cursor (tool cursor).",
				"screenshot: region + scale 2-4 for sharp detail, labels:true to see refs on the image, fullPage for the whole page.",
				"Design: inspect, highlight, guides, measure, align_check, pick_color, overlay (ruler/grid/crosshair/outlines), inject_css.",
				"DevTools: evaluate (console helpers, top-level await), console_messages, network_requests/detail/rules/conditions, cookies_*, storage, indexeddb, performance, cdp for any raw protocol command.",
			].join(" "),
		},
	);
	registerTools(server, bm);
	return server;
}

const log = (...a) => console.error("[chrome-mcp]", ...a);

if (!config.http) {
	await createServer().connect(new StdioServerTransport());
	log(`stdio ready (profile ${config.userDataDir})`);
} else {
	const loopback = ["127.0.0.1", "localhost", "::1"].includes(config.host);
	if (!loopback && !config.token) {
		log(`Refusing to listen on ${config.host} without a token. Pass --token <secret> or set MCP_TOKEN.`);
		process.exit(1);
	}

	const sessions = new Map(); // sessionId -> transport

	const authorized = (req) => {
		if (!config.token) return true;
		const got = Buffer.from((req.headers.authorization ?? "").replace(/^Bearer\s+/i, ""));
		const want = Buffer.from(config.token);
		return got.length === want.length && timingSafeEqual(got, want);
	};

	const readBody = (req) =>
		new Promise((resolve, reject) => {
			const chunks = [];
			req.on("data", (c) => chunks.push(c));
			req.on("end", () => {
				const s = Buffer.concat(chunks).toString("utf8");
				try {
					resolve(s ? JSON.parse(s) : undefined);
				} catch (e) {
					reject(e);
				}
			});
			req.on("error", reject);
		});

	const httpServer = http.createServer(async (req, res) => {
		const url = new URL(req.url, "http://x");
		if (url.pathname === "/health") {
			res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, chrome: !!bm.browser?.connected }));
			return;
		}
		if (url.pathname !== "/mcp") {
			res.writeHead(404).end();
			return;
		}
		if (!authorized(req)) {
			res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: "unauthorized" }));
			return;
		}

		try {
			const sid = req.headers["mcp-session-id"];
			let transport = sid ? sessions.get(sid) : undefined;
			const body = req.method === "POST" ? await readBody(req) : undefined;

			if (!transport) {
				const isInit = Array.isArray(body) ? body.some((m) => m?.method === "initialize") : body?.method === "initialize";
				if (!isInit) {
					res.writeHead(sid ? 404 : 400, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message: sid ? "Unknown session" : "No session; send initialize first" }, id: null }));
					return;
				}
				transport = new StreamableHTTPServerTransport({
					sessionIdGenerator: () => randomUUID(),
					onsessioninitialized: (id) => sessions.set(id, transport),
				});
				transport.onclose = () => transport.sessionId && sessions.delete(transport.sessionId);
				await createServer().connect(transport);
			}
			await transport.handleRequest(req, res, body);
		} catch (e) {
			log("request failed:", e);
			if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32603, message: String(e?.message ?? e) }, id: null }));
		}
	});

	httpServer.listen(config.port, config.host, () => {
		log(`HTTP ready at http://${config.host}:${config.port}/mcp${config.token ? " (bearer token required)" : ""}`);
		log(`profile ${config.userDataDir}`);
	});
}
