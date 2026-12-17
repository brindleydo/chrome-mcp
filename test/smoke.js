// End-to-end check of every tool group: serves a local test page, drives it headless on a throwaway profile (port 9399).
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const PAGE = `<!doctype html><html><head><title>Smoke</title><style>
body{font-family:sans-serif;margin:20px}
.row{display:flex;gap:16px;margin:12px 0}
.card{width:120px;height:60px;background:#e0e7ff;padding:8px;border:2px solid #6366f1}
#c3{margin-left:3px}
#swatch{width:80px;height:40px;background:rgb(255,87,34)}
#scroller{height:80px;overflow:auto;border:1px solid #999}
#tall{height:2000px;background:linear-gradient(#fff,#ddd)}
#touch{width:200px;height:80px;background:#fde68a}
</style></head><body>
<h1>Hello</h1><p class="tiny" style="font-size:9px">Tiny print for hi-res check</p>
<input id=name placeholder="Your name"><select id=s><option value=a>Apple</option><option value=b>Banana</option></select>
<label><input type=checkbox id=c> Agree</label>
<button id=greet onclick="out.textContent='hi '+document.getElementById('name').value;console.log('clicked')">Greet</button>
<button id=count onclick="this.dataset.n=(+this.dataset.n||0)+1;this.textContent='n='+this.dataset.n">n=0</button>
<button id=api onclick="fetch('/api/data').then(r=>r.text()).then(t=>out.textContent=t)">Load API</button>
<div id=out></div>
<div class=row><div class=card id=c1>One</div><div class=card id=c2>Two</div><div class=card id=c3>Three</div></div>
<div id=swatch></div>
<div id=touch ontouchstart="this.dataset.t=(+this.dataset.t||0)+1;this.textContent='touches '+this.dataset.t">touch me</div>
<div id=scroller><div style="height:400px">inner <p style="margin-top:300px">deep inner</p></div></div>
<iframe srcdoc="<button>Inner</button>" width=200 height=60></iframe>
<div id=tall></div><p id=bottom>The very bottom</p>
<script>document.cookie='smoke=1; path=/';localStorage.setItem('k','v');</script>
</body></html>`;

const srv = http.createServer((req, res) => {
	if (req.url.startsWith("/api/")) return res.writeHead(200, { "content-type": "text/plain" }).end("real api");
	res.writeHead(200, { "content-type": "text/html" }).end(PAGE);
});
await new Promise((r) => srv.listen(0, "127.0.0.1", r));
const URL_ = `http://127.0.0.1:${srv.address().port}/`;

fs.rmSync("test/.profile/mcp-sessions.json", { force: true });
const outDir = path.resolve("test/.out");
fs.mkdirSync(outDir, { recursive: true });

const client = new Client({ name: "smoke", version: "1" });
await client.connect(new StdioClientTransport({
	command: "node",
	args: ["src/server.js", "--headless", "--debug-port", "9399"],
	stderr: "inherit",
	env: { ...process.env, CHROME_USER_DATA: "test/.profile", CHROME_DOWNLOADS: "test/.downloads" },
}));

let failures = 0;
let TAB = null;
let takesTab = new Set();
const check = (ok, label) => {
	if (!ok) failures++;
	console.log(`${ok ? "ok" : "FAIL"}: ${label}`);
};
const call = async (name, args = {}, { show = 600, expect, via = client } = {}) => {
	if (TAB && takesTab.has(name) && !("tabId" in args) && !args.all && args.scope !== "browser") args = { ...args, tabId: TAB };
	const r = await via.callTool({ name, arguments: args });
	const t = r.content.filter((c) => c.type === "text").map((c) => c.text).join("\n");
	const img = r.content.find((c) => c.type === "image");
	const bad = r.isError || (expect && !expect.test(t));
	if (bad) failures++;
	console.log(`\n== ${name} ${JSON.stringify(args).slice(0, 120)}${bad ? "  <<< FAIL" : ""}\n${t.slice(0, show)}${img ? `\n<image ${img.mimeType} ${Math.round(img.data.length * 0.75 / 1024)}KB>` : ""}`);
	return { t, img };
};
const expectError = async (name, args, re) => {
	const r = await client.callTool({ name, arguments: args }).catch((e) => ({ isError: true, content: [{ type: "text", text: String(e.message) }] }));
	const t = r.content?.map((c) => c.text).join("\n") ?? "";
	check(r.isError && re.test(t), `${name} refuses: ${t.slice(0, 140)}`);
};
const save = (img, name) => img && fs.writeFileSync(path.join(outDir, name), Buffer.from(img.data, "base64"));

const listed = (await client.listTools()).tools;
const tools = listed.map((t) => t.name);
takesTab = new Set(listed.filter((t) => t.inputSchema?.properties?.tabId).map((t) => t.name));
console.log(`${tools.length} tools: ${tools.join(", ")}`);

const json = (t) => JSON.parse(t.slice(t.indexOf("{")));
const A = json((await call("session_create", { name: "smoke-a" }, { expect: /"tabId"/ })).t);
TAB = A.tabId;
await expectError("browser_snapshot", {}, /tabId/);

await call("navigate", { url: URL_ }, { expect: /HTTP 200/ });
await call("emulate", { width: 1000, height: 700 }, { expect: /1000x700/ });
const snap = (await call("browser_snapshot", {}, { show: 2000 })).t;
const ref = (label) => new RegExp(`\\[(\\w+)\\] [^\\n]*${label}`).exec(snap)?.[1];

// input
await call("type", { ref: ref("Your name"), text: "Nene" });
await call("type", { selector: "#name", text: "Chị Nhi ơi", mode: "insert" });
await call("fill_form", { fields: [{ selector: "#s", value: "Banana" }, { selector: "#c", value: true }] });
await call("click", { selector: "#greet" }, { expect: /Clicked/ });
await call("get_text", { selector: "#out" }, { expect: /hi Chị Nhi ơi/ });
await call("click_repeat", { selector: "#count", count: 25, intervalMs: 5 }, { expect: /25 times/ });
await call("get_text", { selector: "#count" }, { expect: /n=25/ });
await call("click", { selector: "#count", clickCount: 2 });
await call("click", { selector: "#count", holdMs: 300 });
await call("get_text", { selector: "#count" }, { expect: /n=28/ });
await call("tap", { selector: "#touch", count: 2 });
await call("get_text", { selector: "#touch" }, { expect: /touches 2/ });
await call("swipe", { from: { selector: "#touch" }, direction: "left", distance: 100 });
await call("press_key", { key: "Control+A", selector: "#name" });
await call("press_key", { key: "Shift", action: "press", holdMs: 100 });
await call("cursor", { action: "move", dx: 50, dy: 20 }, { expect: /"x"/ });
await call("cursor", { action: "settings", speed: "fast", crosshair: true });
await call("hover", { selector: "#c2" });
await call("mouse", { action: "hold", durationMs: 200 });
await call("drag", { from: { selector: "#c1" }, to: { selector: "#c3" } }, { expect: /Dragged/ });
await call("scroll", { selector: "#scroller", dy: 120 }, { expect: /Scroll position 0,120/ });
await call("scroll", { mode: "wheel", untilText: "The very bottom" }, { expect: /Found/ });
await call("scroll", { to: "top" }, { expect: /0,0/ });

// reading & inspecting
await call("query", { text: "Three" }, { expect: /"total": [1-9]/ });
await call("inspect", { selector: "#c2" }, { show: 1500, expect: /contrastRatio/ });
save((await call("screenshot", { region: { x: 150, y: 120, width: 200, height: 140 }, scale: 2 })).img, "boxmodel.png");
await call("inspect", { x: 30, y: 40 }, { show: 300, expect: /h1/ });
await call("inspect", { selector: "#greet" }, { show: 2500, expect: /eventListeners|attributes/ });
await call("accessibility_tree", {}, { show: 500, expect: /button "Greet"/ });

// design tools
await call("highlight", { selectorAll: ".card", boxModel: true }, { expect: /"highlighted": 3/ });
await call("measure", { a: { selector: "#c1" }, b: { selector: "#c2" } }, { show: 900, expect: /"horizontalGap": 16/ });
await call("align_check", { selectorAll: ".card" }, { show: 1800, expect: /nearMisses/ });
await call("guides", { targets: [{ selector: "#swatch" }], edges: ["left", "top"], append: true });
await call("overlay", { ruler: true, grid: { size: 10 } });
const sw = (await call("inspect", { selector: "#swatch", highlight: false }, { show: 0 })).t;
const box = JSON.parse(sw).box;
await call("pick_color", { x: box.x + 20, y: box.y + 20, radius: 2 }, { expect: /#ff5722/ });
save((await call("screenshot", { format: "png" })).img, "overlay.png");
await call("overlay", { clear: ["all"] });
save((await call("screenshot", { labels: true, format: "png" })).img, "labels.png");
save((await call("screenshot", { selector: ".tiny", scale: 4, padding: 4 }, { expect: /^\d{4}x\d{2,3} px/ })).img, "hires.png");
save((await call("screenshot", { region: { x: 0, y: 0, width: 300, height: 120 } })).img, "region.png");
save((await call("screenshot", { fullPage: true, scale: 0.5 })).img, "full.jpg");
await call("inject_css", { id: "t", css: "h1{color:rgb(1, 2, 3)}" });
await call("evaluate", { script: "getComputedStyle($('h1')).color" }, { expect: /rgb\(1, 2, 3\)/ });

// devtools
await call("evaluate", { script: "$$('.card').length" }, { expect: /^3$/ });
await call("evaluate", { script: "const r = await fetch('/api/x'); await r.text()" }, { expect: /real api/ });
await call("evaluate", { script: "$('#c3')" }, { expect: /ref e\d+/ });
await call("evaluate", { script: "({a: 1, b: [1, 2], n: document.body})" }, { expect: /"a": 1/ });
await call("evaluate", { script: "return el.textContent", selector: "#c1" }, { expect: /One/ });
await call("evaluate", { script: "document.querySelector('button').textContent", frame: 1 }, { expect: /Inner/ });
await call("console_messages", {}, { expect: /clicked/ });
await call("network_rules", { action: "add", urlPattern: "*/api/*", ruleAction: "fulfill", body: "mocked!", status: 200 }, { expect: /"hits": 0/ });
await call("click", { selector: "#api" });
await call("wait_for", { text: "mocked!" }, { expect: /Done/ });
await call("network_rules", { action: "clear" }, { expect: /off/ });
await call("network_requests", { urlPattern: "api" }, { expect: /GET 200/ });
await call("network_export_har", { file: "smoke.har" }, { expect: /Saved/ });
await call("network_conditions", { preset: "slow3g", cacheDisabled: true }, { expect: /slow3g/ });
await call("network_conditions", { preset: "none", cacheDisabled: false });
await call("performance", { action: "metrics" }, { show: 900, expect: /fcp/ });
await call("cdp", { method: "Runtime.evaluate", params: { expression: "1+1", returnByValue: true } }, { expect: /"value": 2/ });
await call("cdp", { method: "Browser.getVersion", scope: "browser" }, { expect: /product/ });
await call("add_init_script", { action: "add", script: "window.__early = 42" }, { expect: /Added/ });
await call("reload", { hard: true });
await call("evaluate", { script: "window.__early" }, { expect: /42/ });

// storage
await call("cookies_get", {}, { expect: /smoke/ });
await call("cookies_get", { all: true, namesOnly: true }, { expect: /count/ });
await call("storage", { action: "get" }, { expect: /"k": "v"/ });
await call("evaluate", { script: "await new Promise(r => { const q = indexedDB.open('db1'); q.onupgradeneeded = () => q.result.createObjectStore('s', { autoIncrement: true }).add({ hello: 'world' }); q.onsuccess = () => { q.result.close(); r(1); }; })" });
await call("indexeddb", { action: "list" }, { expect: /db1/ });
await call("indexeddb", { action: "read", database: "db1", store: "s" }, { expect: /world/ });
await call("clear_site_data", {}, { expect: /Cleared/ });
await call("storage", { action: "get" }, { expect: /\{\}/ });

// emulation, tabs, window, browser
await call("emulate", { colorScheme: "dark", timezone: "Asia/Ho_Chi_Minh", locale: "vi-VN", cpuThrottle: 2 }, { expect: /timezone/ });
await call("evaluate", { script: "[matchMedia('(prefers-color-scheme: dark)').matches, Intl.DateTimeFormat().resolvedOptions().timeZone]" }, { expect: /true[\s\S]*(Ho_Chi_Minh|Saigon)/ });
await call("emulate", { device: "iPhone 15 Pro" }, { expect: /iPhone/ });
await call("emulate", { reset: true });
await call("permissions", { action: "grant", permissions: ["clipboard-read", "clipboard-write"] }, { expect: /Granted/ });
await call("tab_new", { sessionId: A.sessionId, url: URL_ + "?b" }, { expect: /Opened tab t-/ });
await call("tab_duplicate", {}, { expect: /Duplicated/ });
await call("tabs_list", {}, { show: 300 });
await call("history", {}, { expect: /→/ });
await call("window", { action: "get" }, { expect: /windowId/ });
await call("browser_flags", {}, { expect: /flags/ });
await call("save_pdf", { path: "smoke.pdf" }, { expect: /Saved/ });
await call("browser_status", {}, { show: 200, expect: /running/ });

// ---------- sessions: several agents at once ----------
console.log("\n######## sessions ########");
await call("navigate", { url: URL_ }, { expect: /HTTP 200/ });
const B = json((await call("session_create", { name: "smoke-b", url: URL_ }, { expect: /"tabId"/ })).t);
check(B.groupId !== A.groupId && B.tabId !== A.tabId, "session b got its own group and tab");
console.log("chrome tab groups:", A.chromeTabGroups);
await expectError("session_create", { name: "smoke-b" }, /exists/);

// both agents click at the same time in background tabs
await Promise.all([
	call("click_repeat", { selector: "#count", count: 15, intervalMs: 5, tabId: A.tabId }),
	call("click_repeat", { selector: "#count", count: 9, intervalMs: 5, tabId: B.tabId }),
]);
await call("get_text", { selector: "#count", tabId: A.tabId }, { expect: /n=15/ });
await call("get_text", { selector: "#count", tabId: B.tabId }, { expect: /n=9/ });
await call("evaluate", { script: "document.visibilityState", tabId: B.tabId }, { expect: /hidden|visible/ });
await call("tab_options", { tabId: B.tabId, pretendVisible: true });
await call("evaluate", { script: "document.visibilityState + ' ' + document.hidden", tabId: B.tabId }, { expect: /visible false/ });

// network rules stay inside their session
await call("network_rules", { action: "add", urlPattern: "*/api/*", ruleAction: "fulfill", body: "mocked!", tabId: A.tabId }, { expect: /"hits": 0/ });
await call("evaluate", { script: "await (await fetch('/api/z')).text()", tabId: A.tabId }, { expect: /mocked!/ });
await call("evaluate", { script: "await (await fetch('/api/z')).text()", tabId: B.tabId }, { expect: /real api/ });
await call("network_rules", { action: "clear", tabId: A.tabId }, { expect: /off/ });

// a target=_blank link joins the opener's group
await call("evaluate", { script: "const a = document.createElement('a'); a.href = location.href + '?popup'; a.target = '_blank'; a.id = 'pop'; a.textContent = 'pop'; document.body.prepend(a); 1", tabId: B.tabId });
await call("click", { selector: "#pop", tabId: B.tabId }, { expect: /opened new tab/ });
await call("tabs_list", { sessionId: B.sessionId }, { expect: /\?popup/ });
await call("group_create", { sessionId: B.sessionId, name: "smoke-b research", url: URL_ + "?g2" }, { expect: /groupId/ });
await call("tab_focus", { tabId: B.tabId }, { expect: /Focused/ });
const groupsInfo = await call("cdp", { method: "Target.getTargets", scope: "browser" }, { show: 0 });
check(/Smoke/.test(groupsInfo.t), "targets listed");

// a second server process (another agent, or a restarted server) resumes session a
const client2 = new Client({ name: "smoke2", version: "1" });
await client2.connect(new StdioClientTransport({
	command: "node",
	args: ["src/server.js", "--headless", "--debug-port", "9399"],
	stderr: "inherit",
	env: { ...process.env, CHROME_USER_DATA: "test/.profile", CHROME_DOWNLOADS: "test/.downloads" },
}));
await call("session_resume", { sessionId: "smoke-a" }, { via: client2, expect: new RegExp(A.tabId) });
await call("get_text", { selector: "#count", tabId: A.tabId }, { via: client2, expect: /n=15/ });
await call("session_list", {}, { via: client2, expect: /smoke-a[\s\S]*smoke-b|smoke-b[\s\S]*smoke-a/ });
await client2.close();

// browser restart: tabs come back under the same ids
await call("browser_relaunch", {}, { show: 300 });
const resumed = await call("session_resume", { sessionId: A.sessionId }, { expect: new RegExp(A.tabId) });
await call("get_text", { selector: "h1", tabId: A.tabId }, { expect: /Hello/ });
await call("get_text", { selector: "h1", tabId: B.tabId }, { expect: /Hello/ });
console.log("reopened after restart:", /reopened/.test(resumed.t) ? "yes (by URL)" : "no (restored targets reclaimed)");

await call("tab_close", { tabId: B.tabId }, { expect: /Closed/ });
await call("session_close", { sessionId: B.sessionId }, { expect: /Closed session/ });
await call("session_close", { sessionId: A.sessionId }, { expect: /Closed session/ });
await call("session_list", {}, { expect: /No sessions/ });
await call("browser_close");
await client.close();
srv.close();
console.log(`\n${failures ? `${failures} FAILURE(S)` : "ALL PASSED"} — images in ${outDir}`);
process.exit(failures ? 1 : 0);
