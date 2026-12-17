import { z } from "zod";
import { normalizeUrl } from "../browser.js";
import { config } from "../config.js";
import { GROUP_COLORS } from "../sessions.js";
import { pageInfo, tabId, text } from "./common.js";

const color = z.enum(GROUP_COLORS).optional().describe("Tab group colour (default: one not used by other groups)");
const pretendVisible = z.boolean().optional().describe("Make the page believe it is visible and focused while in the background (for sites that pause hidden tabs)");

function describeSession(bm, s, extra = {}) {
	return {
		sessionId: s.id,
		name: s.name,
		groups: s.groups.map((g) => ({
			groupId: g.id,
			name: g.name,
			color: g.color,
			tabs: s.tabs.filter((t) => t.groupId === g.id).map((t) => ({ tabId: t.id, url: t.url, title: t.title })),
		})),
		chromeTabGroups: bm.groups.available ? "on" : bm.groups.error,
		...extra,
	};
}

export function register(tool, bm) {
	tool("session_create", "Start your own browser session: a named Chrome tab group with one background tab. Do this first and pass the returned tabId to every other tool. Keep the sessionId to resume later (after a browser, server or agent restart) with session_resume. Several agents can each run their own session at once.", {
		name: z.string().min(1).describe("Session name, also shown as the tab group title, e.g. 'shopee-search'"),
		url: z.string().optional().describe("Load this in the first tab"),
		color,
		newWindow: z.boolean().optional().describe("Put the session's tabs in a new window"),
		pretendVisible,
	}, async ({ name, url, color, newWindow, pretendVisible }) => {
		const { sessionId, groupId, tabId, page } = await bm.createSession({ name, color, url, newWindow, pretendVisible });
		return text({
			sessionId,
			groupId,
			tabId,
			page: await pageInfo(page),
			chromeTabGroups: bm.groups.available ? "on" : bm.groups.error,
		});
	});

	tool("session_resume", "Pick up an existing session by id or name: reopens any of its tabs that a browser restart lost (at their last URL), regroups them, and lists the tab ids.", {
		sessionId: z.string().describe("Session id (s-…) or name"),
	}, async ({ sessionId }) => {
		const { session, reopened } = await bm.resumeSession(sessionId);
		return text(describeSession(bm, session, reopened.length ? { reopened } : {}));
	});

	tool("session_list", "All saved sessions with their groups and tab counts, newest use first.", {}, async () => {
		const data = bm.store.read();
		if (!data.sessions.length) return text("No sessions. session_create starts one.");
		const rows = [...data.sessions].sort((a, b) => b.lastUsed - a.lastUsed).map((s) => ({
			sessionId: s.id,
			name: s.name,
			groups: s.groups.map((g) => `${g.id} "${g.name}" (${s.tabs.filter((t) => t.groupId === g.id).length} tabs)`),
			lastUsed: new Date(s.lastUsed).toISOString(),
		}));
		return text(rows);
	});

	tool("session_close", "End a session: closes its tabs (or with keepTabs, leaves them open outside any session) and forgets it.", {
		sessionId: z.string().describe("Session id or name"),
		keepTabs: z.boolean().optional(),
	}, async ({ sessionId, keepTabs }) => {
		const s = await bm.closeSession(sessionId, { keepTabs });
		return text(`Closed session ${s.name} (${s.id}), ${s.tabs.length} tab(s) ${keepTabs ? "kept open" : "closed"}.`);
	});

	tool("group_create", "Add another named tab group to a session, with one background tab.", {
		sessionId: z.string(),
		name: z.string().min(1),
		url: z.string().optional(),
		color,
		newWindow: z.boolean().optional(),
	}, async ({ sessionId, name, url, color, newWindow }) => {
		const { groupId, tabId, page } = await bm.createGroup({ sessionId, name, color, url, newWindow });
		return text({ groupId, tabId, page: await pageInfo(page) });
	});

	tool("group_update", "Rename or recolour a tab group.", {
		groupId: z.string(),
		name: z.string().optional(),
		color,
	}, async ({ groupId, name, color }) => {
		await bm.renameGroup(groupId, { name, color });
		return text(`Updated group ${groupId}.`);
	});

	tool("tabs_list", "With sessionId: that session's tabs (open or not). Without: every tab in the browser, with its session tab id, or a targetId for tabs in no session (tab_adopt takes those).", {
		sessionId: z.string().optional(),
	}, async ({ sessionId }) => text(await bm.listTabs(sessionId)));

	tool("tab_new", "Open a background tab in a group (or the session's first group). It does not steal focus; use tab_focus to show it.", {
		sessionId: z.string().optional(),
		groupId: z.string().optional(),
		url: z.string().optional(),
		focus: z.boolean().optional().describe("Bring it to the front"),
		newWindow: z.boolean().optional(),
		pretendVisible,
	}, async ({ sessionId, groupId, url, focus, newWindow, pretendVisible }) => {
		if (!sessionId && !groupId) throw new Error("Give sessionId or groupId.");
		const { tabId, page } = await bm.openTab({ sessionId, groupId, url, focus, newWindow, pretendVisible });
		return text(`Opened tab ${tabId}. ${await pageInfo(page)}`);
	});

	tool("tab_adopt", "Take a browser tab that is in no session (one the user opened, listed by tabs_list with a targetId) into your session.", {
		targetId: z.string().describe("Target id from tabs_list (a unique prefix is enough)"),
		sessionId: z.string().optional(),
		groupId: z.string().optional(),
	}, async ({ targetId, sessionId, groupId }) => {
		if (!sessionId && !groupId) throw new Error("Give sessionId or groupId.");
		const { tabId, page } = await bm.adoptTab({ targetId, sessionId, groupId });
		return text(`Adopted as tab ${tabId}. ${await pageInfo(page)}`);
	});

	tool("tab_focus", "Bring a tab to the front and focus its window, for the user to see. Tools work on background tabs without this.", { tabId }, async ({ tabId }) => {
		const page = await bm.focusTab(tabId);
		return text(`Focused ${tabId}. ${await pageInfo(page)}`);
	});

	tool("tab_options", "Change a tab's options.", { tabId, pretendVisible }, async ({ tabId, pretendVisible }) => {
		await bm.setTabOptions(tabId, { pretendVisible });
		return text(`Tab ${tabId}: pretendVisible ${!!pretendVisible}.`);
	});

	tool("tab_close", "Close a session tab (with keep, leave it open but remove it from the session).", {
		tabId,
		keep: z.boolean().optional(),
	}, async ({ tabId, keep }) => {
		await bm.closeTab(tabId, { keep });
		return text(`${keep ? "Released" : "Closed"} tab ${tabId}.`);
	});

	tool("tab_duplicate", "Open a copy of a tab's current URL as a new background tab in the same group.", { tabId }, async ({ tabId }) => {
		const src = await bm.page(tabId);
		const { tab } = bm.store.findTab(tabId);
		const { tabId: id, page } = await bm.openTab({ groupId: tab.groupId, url: src.url() });
		return text(`Duplicated into tab ${id}. ${await pageInfo(page)}`);
	});

	tool("navigate", "Load a URL in a tab and wait for it. chrome:// pages work too.", {
		url: z.string(),
		waitUntil: z.enum(["load", "domcontentloaded", "networkidle0", "networkidle2"]).optional().describe("Default domcontentloaded"),
		timeout: z.number().optional(),
		referer: z.string().optional(),
		tabId,
	}, async ({ url, waitUntil, timeout, referer, tabId }) => {
		const page = await bm.page(tabId);
		const res = await page.goto(normalizeUrl(url), { waitUntil: waitUntil ?? "domcontentloaded", timeout: timeout ?? config.navTimeout, referer });
		return text(`HTTP ${res?.status() ?? "-"}. ${await pageInfo(page)}`);
	});

	for (const [name, desc, fn] of [
		["go_back", "Go back in history.", (p, o) => p.goBack(o)],
		["go_forward", "Go forward in history.", (p, o) => p.goForward(o)],
	]) {
		tool(name, desc, { tabId }, async ({ tabId }) => {
			const page = await bm.page(tabId);
			await fn(page, { waitUntil: "domcontentloaded", timeout: config.navTimeout });
			return text(await pageInfo(page));
		});
	}

	tool("reload", "Reload the page, optionally bypassing the cache.", { hard: z.boolean().optional().describe("Ignore cache"), tabId }, async ({ hard, tabId }) => {
		const page = await bm.page(tabId);
		if (hard) {
			const s = await bm.cdp(page);
			await Promise.all([page.waitForNavigation({ waitUntil: "domcontentloaded", timeout: config.navTimeout }).catch(() => {}), s.send("Page.reload", { ignoreCache: true })]);
		} else {
			await page.reload({ waitUntil: "domcontentloaded", timeout: config.navTimeout });
		}
		return text(await pageInfo(page));
	});

	tool("history", "A tab's back/forward history, or jump to one entry.", {
		gotoIndex: z.number().int().optional().describe("Index from the list to navigate to"),
		tabId,
	}, async ({ gotoIndex, tabId }) => {
		const page = await bm.page(tabId);
		const s = await bm.cdp(page);
		const { currentIndex, entries } = await s.send("Page.getNavigationHistory");
		if (gotoIndex != null) {
			const e = entries[gotoIndex];
			if (!e) throw new Error(`No entry ${gotoIndex}`);
			await Promise.all([page.waitForNavigation({ waitUntil: "domcontentloaded", timeout: config.navTimeout }).catch(() => {}), s.send("Page.navigateToHistoryEntry", { entryId: e.id })]);
			return text(`Went to entry ${gotoIndex}. ${await pageInfo(page)}`);
		}
		return text(entries.map((e, i) => `${i === currentIndex ? "→" : " "} ${i}: ${e.title || "(untitled)"} — ${e.url}`).join("\n"));
	});
}
