import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import puppeteer from "puppeteer-core";
import { config } from "./config.js";
import { GroupBridge } from "./groups.js";
import { restoreOverlay } from "./overlay-client.js";
import { GROUP_COLORS, SessionStore, newId } from "./sessions.js";

const MAX_CONSOLE = 1000;
const MAX_NETWORK = 2000;

export const DEFAULT_FLAGS = { args: [], enableFeatures: [], disableFeatures: [], labs: null };

export function readFlags() {
	try {
		return { ...DEFAULT_FLAGS, ...JSON.parse(fs.readFileSync(config.flagsFile, "utf8")) };
	} catch {
		return { ...DEFAULT_FLAGS };
	}
}

export function writeFlags(flags) {
	fs.writeFileSync(config.flagsFile, JSON.stringify(flags, null, "\t") + "\n");
}

const tid = (target) => target._targetId;

const VISIBLE_JS = `(() => {
	const def = (k, v) => { try { Object.defineProperty(Document.prototype, k, { get: () => v, configurable: true }); } catch {} };
	def("visibilityState", "visible");
	def("hidden", false);
	def("webkitVisibilityState", "visible");
	def("webkitHidden", false);
	document.addEventListener("visibilitychange", (e) => e.stopImmediatePropagation(), true);
})()`;

/**
 * Owns the Chrome process and the tabs agents drive. Chrome is spawned detached on a
 * fixed debugging port, so it outlives the MCP server and a restarted server just
 * reconnects. Agents work in sessions (see sessions.js): each session has named tab
 * groups holding tabs with stable ids, all kept in the profile so they can be resumed.
 * Tabs open in the background and are driven without being focused.
 */
export class BrowserManager {
	constructor() {
		this.browser = null;
		this.connecting = null;
		this.browserSession = null;
		this.pages = new Map(); // targetId -> page this process has attached listeners to
		this.state = new WeakMap(); // page -> TabState
		this.store = new SessionStore();
		this.groups = new GroupBridge(this);
		this.recovering = new Map();
		this.urlTimers = new Map();
		this.touched = new Map();
		this.popups = [];
		this.downloads = [];
		this.dialogPolicy = { action: "accept", promptText: "" };
		this.cursorSettings = { visible: true, speed: "fast", color: "#ff3b6b", crosshair: false };
		this.rules = []; // network interception rules, each scoped to a session
		this.nextRuleId = 1;
	}

	async ensure(opts = {}) {
		if (this.browser?.connected) return this.browser;
		if (!this.connecting) {
			this.connecting = this.#connectOrLaunch(opts).finally(() => {
				this.connecting = null;
			});
		}
		return this.connecting;
	}

	get browserURL() {
		return `http://127.0.0.1:${config.debugPort}`;
	}

	async #connectOrLaunch({ headless = config.headless, restore = false } = {}) {
		let browser = await tryConnect(this.browserURL);
		let launched = false;

		if (!browser) {
			fs.mkdirSync(config.userDataDir, { recursive: true });
			const flags = readFlags();
			applyLabs(flags.labs);
			const args = [
				`--remote-debugging-port=${config.debugPort}`,
				`--user-data-dir=${config.userDataDir}`,
				"--no-first-run",
				"--no-default-browser-check",
				// Lets the tab-group helper extension load over the debugging port.
				"--enable-unsafe-extension-debugging",
				// Background tabs keep full-speed timers and rendering, so agents never need focus.
				"--disable-background-timer-throttling",
				"--disable-backgrounding-occluded-windows",
				"--disable-renderer-backgrounding",
				...flags.args,
				...config.extraArgs,
			];
			if (flags.enableFeatures.length) args.push(`--enable-features=${flags.enableFeatures.join(",")}`);
			if (flags.disableFeatures.length) args.push(`--disable-features=${flags.disableFeatures.join(",")}`);
			if (headless) args.push("--headless=new", "--window-size=1366,900");
			if (restore) args.push("--restore-last-session");
			else args.push("about:blank");

			const child = spawn(config.chromePath, args, { detached: true, stdio: "ignore" });
			child.unref();

			const deadline = Date.now() + 20000;
			while (!browser && Date.now() < deadline) {
				await sleep(250);
				browser = await tryConnect(this.browserURL);
			}
			if (!browser) throw new Error(`Chrome did not open its debugging port ${config.debugPort} within 20s (path: ${config.chromePath})`);
			launched = true;
		}

		this.browser = browser;
		this.browserSession = null;
		this.pages.clear();

		browser.on("disconnected", () => {
			if (this.browser === browser) {
				this.browser = null;
				this.browserSession = null;
			}
		});
		browser.on("targetcreated", (target) => this.#onTargetCreated(target).catch(() => {}));
		browser.on("targetchanged", (target) => this.#onTargetChanged(target));
		browser.on("targetdestroyed", (target) => this.pages.delete(tid(target)));

		await this.#setupDownloads(browser);
		if (launched) {
			if (restore) await sleep(1500);
			this.#reclaim();
		}
		return browser;
	}

	async browserCdp() {
		const browser = await this.ensure();
		if (!this.browserSession) this.browserSession = await browser.target().createCDPSession();
		return this.browserSession;
	}

	async #setupDownloads(browser) {
		fs.mkdirSync(config.downloadDir, { recursive: true });
		try {
			const session = await browser.target().createCDPSession();
			await session.send("Browser.setDownloadBehavior", {
				behavior: "allow",
				downloadPath: config.downloadDir,
				eventsEnabled: true,
			});
			session.on("Browser.downloadWillBegin", (e) => {
				this.downloads.push({ guid: e.guid, url: e.url, file: path.join(config.downloadDir, e.suggestedFilename), state: "inProgress", received: 0, total: 0 });
			});
			session.on("Browser.downloadProgress", (e) => {
				const d = this.downloads.find((x) => x.guid === e.guid);
				if (d) Object.assign(d, { state: e.state, received: e.receivedBytes, total: e.totalBytes });
			});
		} catch {
			// Older Chrome without browser-level download control.
		}
	}

	// ---------- target events ----------

	/** A tab opened by a tab this process drives (target=_blank, window.open) joins the opener's group. */
	async #onTargetCreated(target) {
		if (target.type() !== "page") return;
		const opener = target.opener();
		if (!opener || !this.pages.has(tid(opener))) return;
		const owner = this.store.findTarget(tid(opener));
		if (!owner) return;
		const tabId = this.store.update((d) => {
			if (this.store.findTarget(tid(target), d)) return null;
			const s = d.sessions.find((x) => x.id === owner.session.id);
			if (!s) return null;
			const tab = { id: newId("t"), groupId: owner.tab.groupId, targetId: tid(target), url: target.url(), title: "", created: Date.now(), openedBy: owner.tab.id };
			s.tabs.push(tab);
			return tab.id;
		});
		if (!tabId) return;
		this.popups.push({ tabId, opener: owner.tab.id, time: Date.now() });
		if (this.popups.length > 50) this.popups.shift();
		const page = await target.page();
		if (page) this.#register(page);
		await this.#group(owner.group, [tid(target)]);
	}

	#onTargetChanged(target) {
		if (target.type() !== "page") return;
		const id = tid(target);
		if (!this.store.findTarget(id)) return;
		clearTimeout(this.urlTimers.get(id));
		this.urlTimers.set(id, setTimeout(() => {
			this.urlTimers.delete(id);
			this.#saveUrl(id, target.url());
		}, 800));
	}

	#saveUrl(targetId, url) {
		const found = this.store.findTarget(targetId);
		if (!found || !url || found.tab.url === url || url.startsWith("chrome-error:")) return;
		this.store.update((d) => {
			const r = this.store.findTarget(targetId, d);
			if (r) r.tab.url = url;
		});
	}

	/** After Chrome restores its last session, give orphaned session tabs back their restored targets (matched by URL). */
	#reclaim() {
		const targets = this.browser.targets().filter((t) => t.type() === "page");
		const live = new Set(targets.map(tid));
		this.store.update((d) => {
			const claimed = new Set(d.sessions.flatMap((s) => s.tabs.map((t) => t.targetId)).filter((id) => live.has(id)));
			for (const s of d.sessions) {
				for (const tab of s.tabs) {
					if (live.has(tab.targetId)) continue;
					const t = targets.find((x) => !claimed.has(tid(x)) && x.url() === tab.url);
					if (t) {
						tab.targetId = tid(t);
						claimed.add(tab.targetId);
					}
				}
			}
		});
	}

	// ---------- per-tab state ----------

	#register(page) {
		const targetId = tid(page.target());
		const known = this.state.get(page);
		if (known) {
			this.pages.set(targetId, page);
			return known;
		}
		this.pages.set(targetId, page);
		const st = {
			targetId,
			tabId: null,
			sessionId: null,
			console: [],
			network: [],
			requests: new Map(),
			netSeq: 1,
			refFrames: [],
			dialogs: [],
			cursor: { x: null, y: null },
			modes: {},
			initScripts: [],
			cdp: null,
			intercepting: false,
			visibleScript: null,
			awake: false,
		};
		this.state.set(page, st);

		page.on("console", (msg) => {
			push(st.console, { time: Date.now(), type: msg.type(), text: msg.text(), location: msg.location()?.url ?? "" }, MAX_CONSOLE);
		});
		page.on("pageerror", (err) => {
			push(st.console, { time: Date.now(), type: "pageerror", text: String(err?.stack || err?.message || err) }, MAX_CONSOLE);
		});
		page.on("request", (req) => {
			const entry = { id: st.netSeq++, time: Date.now(), method: req.method(), url: req.url(), type: req.resourceType(), status: null, failure: null };
			st.requests.set(req, entry);
			entry._req = req;
			push(st.network, entry, MAX_NETWORK);
			if (st.intercepting) this.#intercept(req, st);
		});
		page.on("response", (res) => {
			const entry = st.requests.get(res.request());
			if (entry) {
				entry.status = res.status();
				entry.endTime = Date.now();
				entry._res = res;
			}
		});
		page.on("requestfailed", (req) => {
			const entry = st.requests.get(req);
			if (entry) entry.failure = req.failure()?.errorText ?? "failed";
		});
		page.on("dialog", async (dialog) => {
			push(st.dialogs, { time: Date.now(), type: dialog.type(), message: dialog.message(), handled: this.dialogPolicy.action }, 100);
			try {
				if (this.dialogPolicy.action === "dismiss") await dialog.dismiss();
				else await dialog.accept(dialog.type() === "prompt" ? this.dialogPolicy.promptText : undefined);
			} catch {}
		});
		page.on("load", () => restoreOverlay(this, page).catch(() => {}));
		return st;
	}

	stateOf(page) {
		return this.#register(page);
	}

	async cdp(page) {
		const st = this.stateOf(page);
		if (!st.cdp) st.cdp = await page.createCDPSession();
		return st.cdp;
	}

	/** Session tab id of a page, or null for tabs outside any session. */
	idOf(page) {
		return this.store.findTarget(tid(page.target()))?.tab.id ?? null;
	}

	targetIdOf(page) {
		return tid(page.target());
	}

	// ---------- resolving tabs ----------

	/** The page behind a session tab id. A tab lost to a browser restart is found again or reopened at its last URL. */
	async page(tabId) {
		if (!tabId) throw new Error("tabId is required. Call session_create (or session_resume) first and pass one of its tab ids.");
		await this.ensure();
		const found = this.store.findTab(String(tabId));
		if (!found) throw new Error(`No tab ${tabId}. session_resume lists a session's tabs and tabs_list shows every tab.`);
		let page = await this.#livePage(found.tab.targetId);
		if (!page) page = await this.#recoverOnce(found);
		const st = this.stateOf(page);
		if (st.tabId !== found.tab.id) {
			st.tabId = found.tab.id;
			st.sessionId = found.session.id;
			await this.#applyTabOptions(page, found.tab);
			if (this.rules.length) await this.syncInterception(page).catch(() => {});
		}
		this.#touch(found.session.id);
		return page;
	}

	async #livePage(targetId) {
		const known = this.pages.get(targetId);
		if (known && !known.isClosed()) return known;
		const target = this.browser.targets().find((t) => t.type() === "page" && tid(t) === targetId);
		if (!target) return null;
		const page = await target.page().catch(() => null);
		if (page) this.#register(page);
		return page;
	}

	#recoverOnce(found) {
		const key = found.tab.id;
		if (!this.recovering.has(key)) {
			this.recovering.set(key, this.#recover(found).finally(() => this.recovering.delete(key)));
		}
		return this.recovering.get(key);
	}

	async #recover({ tab }) {
		// Another server process may have recovered it already.
		const fresh = this.store.findTab(tab.id);
		if (!fresh) throw new Error(`Tab ${tab.id} was closed.`);
		if (fresh.tab.targetId !== tab.targetId) {
			const page = await this.#livePage(fresh.tab.targetId);
			if (page) return page;
		}
		const data = this.store.read();
		const claimed = new Set(data.sessions.flatMap((s) => s.tabs.map((t) => t.targetId)));
		const target = this.browser.targets().find((t) => t.type() === "page" && !claimed.has(tid(t)) && t.url() === fresh.tab.url);
		let page = target ? await target.page().catch(() => null) : null;
		if (!page) page = (await this.#createTarget(fresh.tab.url || "about:blank")).page;
		const targetId = tid(page.target());
		this.store.update((d) => {
			const r = this.store.findTab(tab.id, d);
			if (r) r.tab.targetId = targetId;
		});
		this.#register(page);
		const now = this.store.findTab(tab.id);
		if (now) await this.#group(now.group, [targetId]);
		return page;
	}

	/**
	 * Keeps a background tab rendering so it can be driven without focus. Focus emulation
	 * makes Chrome treat the tab as captured: requestAnimationFrame, IntersectionObserver
	 * (lazy loading, infinite scroll) and element clicks work. After drag or wheel input a
	 * hidden tab still drops to about one frame a second (screenshots then stall), which a
	 * tiny screencast prevents. Both last as long as this process's CDP session.
	 */
	async #applyTabOptions(page, tab) {
		const st = this.stateOf(page);
		const cdp = await this.cdp(page);
		if (!st.awake) {
			st.awake = true;
			await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true }).catch(() => {});
			cdp.on("Page.screencastFrame", (f) => cdp.send("Page.screencastFrameAck", { sessionId: f.sessionId }).catch(() => {}));
			await cdp.send("Page.startScreencast", { format: "jpeg", quality: 1, maxWidth: 16, maxHeight: 16, everyNthFrame: 60 }).catch(() => {});
		}
		if (tab.pretendVisible && !st.visibleScript) {
			st.visibleScript = (await page.evaluateOnNewDocument(VISIBLE_JS)).identifier;
			await page.evaluate(VISIBLE_JS).catch(() => {});
		} else if (!tab.pretendVisible && st.visibleScript) {
			await page.removeScriptToEvaluateOnNewDocument(st.visibleScript).catch(() => {});
			st.visibleScript = null;
		}
	}

	/** Restart the keepalive screencast; brings a background tab that stalled at ~1 frame/s back to full rate. */
	async nudge(page) {
		const cdp = await this.cdp(page);
		await cdp.send("Page.stopScreencast").catch(() => {});
		await cdp.send("Page.startScreencast", { format: "jpeg", quality: 1, maxWidth: 16, maxHeight: 16, everyNthFrame: 60 }).catch(() => {});
	}

	#touch(sessionId) {
		const last = this.touched.get(sessionId) ?? 0;
		if (Date.now() - last < 60000) return;
		this.touched.set(sessionId, Date.now());
		this.store.update((d) => {
			const s = d.sessions.find((x) => x.id === sessionId);
			if (s) s.lastUsed = Date.now();
		});
	}

	async #createTarget(url, { background = true, newWindow = false } = {}) {
		const session = await this.browserCdp();
		const { targetId } = await session.send("Target.createTarget", { url: url || "about:blank", background, newWindow });
		const target = await this.browser.waitForTarget((t) => tid(t) === targetId, { timeout: 10000 });
		const page = await target.page();
		this.#register(page);
		return { targetId, page };
	}

	async #group(group, targetIds) {
		if (!group || !targetIds.length) return;
		const gid = await this.groups.call("group", targetIds, { groupId: group.chromeGroupId, title: group.name, color: group.color });
		if (gid != null && gid !== group.chromeGroupId) {
			this.store.update((d) => {
				const r = this.store.findGroup({ groupId: group.id }, d);
				if (r) r.group.chromeGroupId = gid;
			});
		}
	}

	// ---------- sessions ----------

	async createSession({ name, color, url, newWindow, pretendVisible }) {
		await this.ensure();
		if (this.store.session(name)) throw new Error(`A session named "${name}" exists. Use session_resume, or pick another name.`);
		const sessionId = newId("s");
		const now = Date.now();
		this.store.update((d) => {
			d.sessions.push({ id: sessionId, name, created: now, lastUsed: now, groups: [], tabs: [] });
		});
		const out = await this.createGroup({ sessionId, name, color, url, newWindow, pretendVisible });
		return { sessionId, ...out };
	}

	async createGroup({ sessionId, name, color, url, newWindow, pretendVisible }) {
		const session = this.store.session(sessionId);
		if (!session) throw new Error(`No session ${sessionId}.`);
		const groupId = newId("g");
		const used = this.store.read().sessions.flatMap((s) => s.groups.map((g) => g.color));
		color ??= GROUP_COLORS.find((c) => !used.includes(c)) ?? GROUP_COLORS[used.length % GROUP_COLORS.length];
		this.store.update((d) => {
			const s = d.sessions.find((x) => x.id === session.id);
			s.groups.push({ id: groupId, name: name ?? s.name, color, chromeGroupId: null });
		});
		const { tabId, page } = await this.openTab({ groupId, url, newWindow, pretendVisible });
		return { groupId, tabId, page };
	}

	/** Open a background tab in a group (or a session's first group). */
	async openTab({ sessionId, groupId, url, newWindow, focus, pretendVisible }) {
		await this.ensure();
		const found = this.store.findGroup({ groupId, sessionId });
		if (!found?.group) throw new Error(groupId ? `No group ${groupId}.` : `No session ${sessionId}.`);
		const { targetId, page } = await this.#createTarget("about:blank", { newWindow });
		const tabId = newId("t");
		this.store.update((d) => {
			const s = d.sessions.find((x) => x.id === found.session.id);
			s.tabs.push({ id: tabId, groupId: found.group.id, targetId, url: "about:blank", title: "", created: Date.now(), pretendVisible: !!pretendVisible });
		});
		await this.#group(found.group, [targetId]);
		await this.page(tabId);
		if (url) await page.goto(normalizeUrl(url), { waitUntil: "domcontentloaded", timeout: config.navTimeout });
		if (focus) await this.focusTab(tabId);
		return { tabId, page, session: found.session, group: found.group };
	}

	/** Bring a browser tab that is in no session (e.g. one the user opened) into a group. */
	async adoptTab({ sessionId, groupId, targetId }) {
		await this.ensure();
		const found = this.store.findGroup({ groupId, sessionId });
		if (!found?.group) throw new Error(groupId ? `No group ${groupId}.` : `No session ${sessionId}.`);
		const owner = this.store.findTarget(targetId);
		if (owner) throw new Error(`That tab is already ${owner.tab.id} in session ${owner.session.name} (${owner.session.id}).`);
		const target = this.browser.targets().find((t) => t.type() === "page" && tid(t).startsWith(targetId));
		if (!target) throw new Error(`No browser tab with target id ${targetId}. tabs_list shows them.`);
		const tabId = newId("t");
		this.store.update((d) => {
			const s = d.sessions.find((x) => x.id === found.session.id);
			s.tabs.push({ id: tabId, groupId: found.group.id, targetId: tid(target), url: target.url(), title: "", created: Date.now(), pretendVisible: false });
		});
		await this.#group(found.group, [tid(target)]);
		return { tabId, page: await this.page(tabId) };
	}

	/** Remove a tab from its session. It is closed unless keep is set. */
	async closeTab(tabId, { keep = false } = {}) {
		await this.ensure();
		const found = this.store.findTab(tabId);
		if (!found) throw new Error(`No tab ${tabId}.`);
		const page = await this.#livePage(found.tab.targetId);
		this.store.update((d) => {
			const s = d.sessions.find((x) => x.id === found.session.id);
			if (s) s.tabs = s.tabs.filter((t) => t.id !== tabId);
		});
		if (page) {
			if (keep) await this.groups.call("ungroup", [found.tab.targetId]);
			else await page.close().catch(() => {});
			this.pages.delete(found.tab.targetId);
		}
		return found;
	}

	async focusTab(tabId) {
		const page = await this.page(tabId);
		await page.bringToFront();
		await this.groups.call("focus", tid(page.target()));
		return page;
	}

	async setTabOptions(tabId, { pretendVisible }) {
		this.store.update((d) => {
			const r = this.store.findTab(tabId, d);
			if (!r) throw new Error(`No tab ${tabId}.`);
			if (pretendVisible != null) r.tab.pretendVisible = pretendVisible;
		});
		const page = await this.page(tabId);
		await this.#applyTabOptions(page, this.store.findTab(tabId).tab);
		return page;
	}

	/** Make sure every tab of a session is open and grouped. */
	async resumeSession(sessionId) {
		await this.ensure();
		const session = this.store.session(sessionId);
		if (!session) throw new Error(`No session ${sessionId}. session_list shows the saved ones.`);
		const reopened = [];
		for (const tab of session.tabs) {
			const before = tab.targetId;
			try {
				const page = await this.page(tab.id);
				if (tid(page.target()) !== before) reopened.push(tab.id);
			} catch {}
		}
		const fresh = this.store.session(session.id);
		for (const group of fresh.groups) {
			await this.#group(group, fresh.tabs.filter((t) => t.groupId === group.id).map((t) => t.targetId));
		}
		await this.refreshTitles();
		return { session: this.store.session(session.id), reopened };
	}

	async closeSession(sessionId, { keepTabs = false } = {}) {
		await this.ensure();
		const session = this.store.session(sessionId);
		if (!session) throw new Error(`No session ${sessionId}.`);
		for (const tab of session.tabs) await this.closeTab(tab.id, { keep: keepTabs }).catch(() => {});
		this.store.update((d) => {
			d.sessions = d.sessions.filter((s) => s.id !== session.id);
		});
		this.rules = this.rules.filter((r) => r.sessionId !== session.id);
		return session;
	}

	async renameGroup(groupId, { name, color }) {
		const found = this.store.findGroup({ groupId });
		if (!found) throw new Error(`No group ${groupId}.`);
		this.store.update((d) => {
			const r = this.store.findGroup({ groupId }, d);
			if (name) r.group.name = name;
			if (color) r.group.color = color;
		});
		const props = {};
		if (name) props.title = name;
		if (color) props.color = color;
		await this.groups.call("update", found.group.chromeGroupId, found.group.name, props);
	}

	/** Store current URLs and titles of live session tabs. */
	async refreshTitles() {
		const session = await this.browserCdp();
		const { targetInfos } = await session.send("Target.getTargets");
		const byId = new Map(targetInfos.filter((t) => t.type === "page").map((t) => [t.targetId, t]));
		this.store.update((d) => {
			for (const s of d.sessions) {
				for (const tab of s.tabs) {
					const t = byId.get(tab.targetId);
					if (t) {
						tab.title = t.title;
						if (t.url && !t.url.startsWith("chrome-error:")) tab.url = t.url;
					}
				}
			}
		});
		return byId;
	}

	/** Every browser tab with its session tab id, or one session's tabs (including ones not open right now). */
	async listTabs(sessionId) {
		await this.ensure();
		const byId = await this.refreshTitles();
		const data = this.store.read();
		if (sessionId) {
			const s = this.store.session(sessionId, data);
			if (!s) throw new Error(`No session ${sessionId}.`);
			return s.tabs.map((t) => ({ tabId: t.id, groupId: t.groupId, url: clipUrl(t.url), title: t.title, open: byId.has(t.targetId) }));
		}
		return [...byId.values()].map((t) => {
			const owner = this.store.findTarget(t.targetId, data);
			return owner
				? { tabId: owner.tab.id, session: `${owner.session.name} (${owner.session.id})`, groupId: owner.tab.groupId, url: clipUrl(t.url), title: t.title }
				: { tabId: null, targetId: t.targetId, url: clipUrl(t.url), title: t.title };
		});
	}

	/** Tabs a tab has opened (popups, target=_blank links) not reported yet. */
	takePopups(tabId) {
		const out = this.popups.filter((p) => p.opener === tabId && !p.reported);
		for (const p of out) p.reported = true;
		return out.map((p) => p.tabId);
	}

	// ---------- browser lifecycle ----------

	async closeBrowser() {
		if (!this.browser) {
			const b = await tryConnect(this.browserURL);
			if (!b) return false;
			this.browser = b;
		}
		await this.refreshTitles().catch(() => {});
		await this.browser.close().catch(() => {});
		this.browser = null;
		this.browserSession = null;
		this.pages.clear();
		await waitForExit();
		return true;
	}

	async relaunch({ headless, restore = true } = {}) {
		await this.closeBrowser();
		return this.ensure({ headless: headless ?? config.headless, restore });
	}

	// ---------- request interception ----------

	async syncInterception(page) {
		const st = this.stateOf(page);
		const want = !!st.sessionId && this.rules.some((r) => r.sessionId === st.sessionId);
		if (st.intercepting === want) return;
		st.intercepting = want;
		await page.setRequestInterception(want);
	}

	async syncInterceptionAll() {
		await this.ensure();
		for (const page of this.pages.values()) if (!page.isClosed()) await this.syncInterception(page).catch(() => {});
	}

	async #intercept(req, st) {
		try {
			if (req.isInterceptResolutionHandled()) return;
			const rule = this.rules.find((r) => r.sessionId === st.sessionId && ruleMatches(r, req));
			if (!rule) return await req.continue();
			rule.hits++;
			if (rule.delayMs) await sleep(rule.delayMs);
			if (rule.action === "block") return await req.abort(rule.errorCode ?? "blockedbyclient");
			if (rule.action === "fulfill") {
				return await req.respond({
					status: rule.status ?? 200,
					headers: rule.headers ?? {},
					contentType: rule.contentType ?? "text/plain",
					body: rule.bodyBase64 ? Buffer.from(rule.bodyBase64, "base64") : (rule.body ?? ""),
				});
			}
			const overrides = {};
			if (rule.requestHeaders) overrides.headers = { ...req.headers(), ...rule.requestHeaders };
			if (rule.redirectUrl) overrides.url = rule.redirectUrl;
			if (rule.method) overrides.method = rule.method;
			if (rule.postData != null) overrides.postData = rule.postData;
			await req.continue(overrides);
		} catch {
			// Request already handled or page gone.
		}
	}
}

export function ruleMatches(rule, req) {
	if (rule.resourceTypes?.length && !rule.resourceTypes.includes(req.resourceType())) return false;
	if (rule.method && rule.action !== "modify" && rule.method !== req.method()) return false;
	return patternToRegex(rule.urlPattern).test(req.url());
}

export function patternToRegex(pattern) {
	const m = /^\/(.*)\/([a-z]*)$/.exec(pattern);
	if (m) return new RegExp(m[1], m[2]);
	return new RegExp("^" + pattern.replace(/[.+^${}()|[\]\\?]/g, "\\$&").replace(/\*/g, ".*") + "$");
}

/** Write chrome://flags experiments into Local State. Only safe while Chrome is closed. */
function applyLabs(labs) {
	if (!Array.isArray(labs)) return;
	const file = path.join(config.userDataDir, "Local State");
	let state = {};
	try {
		state = JSON.parse(fs.readFileSync(file, "utf8"));
	} catch {}
	state.browser = { ...(state.browser ?? {}), enabled_labs_experiments: labs };
	fs.writeFileSync(file, JSON.stringify(state));
}

/** Chrome removes the profile lockfile on exit; wait for that so Local State is flushed. */
async function waitForExit() {
	const lock = path.join(config.userDataDir, "lockfile");
	const deadline = Date.now() + 15000;
	while (Date.now() < deadline) {
		const portOpen = await fetch(`http://127.0.0.1:${config.debugPort}/json/version`, { signal: AbortSignal.timeout(500) }).then(() => true, () => false);
		if (!portOpen && !fs.existsSync(lock)) return;
		await sleep(250);
	}
}

async function tryConnect(browserURL) {
	try {
		const res = await fetch(`${browserURL}/json/version`, { signal: AbortSignal.timeout(1500) });
		if (!res.ok) return null;
		return await puppeteer.connect({ browserURL, defaultViewport: null, protocolTimeout: 120000 });
	} catch {
		return null;
	}
}

function push(arr, item, max) {
	arr.push(item);
	if (arr.length > max) arr.splice(0, arr.length - max);
}

export function sleep(ms) {
	return new Promise((r) => setTimeout(r, ms));
}

export function normalizeUrl(url) {
	return /^[a-z][a-z0-9+.-]*:/i.test(url) ? url : "https://" + url;
}

function clipUrl(url = "") {
	return url.length > 200 ? url.slice(0, 199) + "…" : url;
}
