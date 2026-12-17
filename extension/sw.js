// Called by chrome-mcp through the DevTools protocol (worker.evaluate). Tabs are
// addressed by DevTools target ids, mapped to chrome.tabs ids via chrome.debugger.getTargets.

const COLORS = ["grey", "blue", "red", "yellow", "green", "pink", "purple", "cyan", "orange"];

async function tabIdsFor(targetIds) {
	const targets = await chrome.debugger.getTargets();
	return targetIds.map((id) => targets.find((t) => t.id === id)?.tabId).filter((id) => id != null);
}

async function liveGroup(groupId, title) {
	if (groupId != null) {
		try {
			return (await chrome.tabGroups.get(groupId)).id;
		} catch {}
	}
	if (title) {
		const [g] = await chrome.tabGroups.query({ title });
		if (g) return g.id;
	}
	return null;
}

self.mcp = {
	async group(targetIds, { groupId, title, color } = {}) {
		const tabIds = await tabIdsFor(targetIds);
		if (!tabIds.length) return null;
		const existing = await liveGroup(groupId, title);
		const id = await chrome.tabs.group(existing != null ? { groupId: existing, tabIds } : { tabIds });
		const props = {};
		if (title != null) props.title = title;
		if (COLORS.includes(color)) props.color = color;
		if (Object.keys(props).length) await chrome.tabGroups.update(id, props);
		return id;
	},

	async ungroup(targetIds) {
		const tabIds = await tabIdsFor(targetIds);
		if (tabIds.length) await chrome.tabs.ungroup(tabIds).catch(() => {});
	},

	async update(groupId, title, props) {
		const id = await liveGroup(groupId, title);
		if (id != null) await chrome.tabGroups.update(id, props);
		return id;
	},

	async focus(targetId) {
		const [tabId] = await tabIdsFor([targetId]);
		if (tabId == null) return false;
		const tab = await chrome.tabs.update(tabId, { active: true });
		if (tab.groupId > -1) await chrome.tabGroups.update(tab.groupId, { collapsed: false }).catch(() => {});
		await chrome.windows.update(tab.windowId, { focused: true });
		return true;
	},
};

// Extension API calls reset the service worker idle timer, so it stays reachable.
setInterval(() => chrome.runtime.getPlatformInfo(), 20000);
