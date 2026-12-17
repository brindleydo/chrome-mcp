import { z } from "zod";
import { optTabId, tabId, text } from "./common.js";

const cookieShape = z.object({
	name: z.string(),
	value: z.string(),
	url: z.string().optional(),
	domain: z.string().optional(),
	path: z.string().optional(),
	expires: z.number().optional().describe("Unix seconds"),
	httpOnly: z.boolean().optional(),
	secure: z.boolean().optional(),
	sameSite: z.enum(["Strict", "Lax", "None"]).optional(),
});

export function register(tool, bm) {
	tool("cookies_get", "Read cookies: for the current page, for given URLs, or every cookie in the browser.", {
		urls: z.array(z.string()).optional(),
		all: z.boolean().optional().describe("Every cookie in the profile"),
		domain: z.string().optional().describe("Filter by domain substring"),
		namesOnly: z.boolean().optional().describe("Hide values"),
		tabId: optTabId,
	}, async ({ urls, all, domain, namesOnly, tabId }) => {
		let cookies;
		if (all) cookies = (await (await bm.browserCdp()).send("Storage.getCookies")).cookies;
		else cookies = await (await bm.page(tabId)).cookies(...(urls ?? []));
		if (domain) cookies = cookies.filter((c) => c.domain.includes(domain));
		if (namesOnly) cookies = cookies.map((c) => ({ name: c.name, domain: c.domain, path: c.path, expires: c.expires, httpOnly: c.httpOnly, secure: c.secure }));
		return text({ count: cookies.length, cookies });
	});

	tool("cookies_set", "Set cookies. Each needs name, value and url or domain.", { cookies: z.array(cookieShape), tabId }, async ({ cookies, tabId }) => {
		await (await bm.page(tabId)).setCookie(...cookies);
		return text(`Set ${cookies.length} cookie(s).`);
	});

	tool("cookies_clear", "Delete cookies: by name on the current site, all cookies of the current site, or (all:true) every cookie in the browser.", {
		names: z.array(z.string()).optional(),
		all: z.boolean().optional(),
		tabId: optTabId,
	}, async ({ names, all, tabId }) => {
		if (all) {
			await (await bm.browserCdp()).send("Storage.clearCookies");
			return text("Deleted every cookie in the profile.");
		}
		const page = await bm.page(tabId);
		const list = await page.cookies();
		const del = names ? list.filter((c) => names.includes(c.name)) : list;
		await page.deleteCookie(...del);
		return text(`Deleted ${del.length} cookie(s).`);
	});

	tool("storage", "Read, write or clear localStorage/sessionStorage of the current page.", {
		area: z.enum(["local", "session"]).optional(),
		action: z.enum(["get", "set", "remove", "clear"]),
		key: z.string().optional(),
		value: z.string().optional(),
		tabId,
	}, async ({ area = "local", action, key, value, tabId }) => {
		const page = await bm.page(tabId);
		const r = await page.evaluate((a) => {
			const s = a.area === "session" ? sessionStorage : localStorage;
			if (a.action === "get") return a.key ? s.getItem(a.key) : Object.fromEntries(Object.entries(s));
			if (a.action === "set") s.setItem(a.key, a.value ?? "");
			if (a.action === "remove") s.removeItem(a.key);
			if (a.action === "clear") s.clear();
			return "ok";
		}, { area, action, key, value });
		return text(r);
	});

	tool("indexeddb", "IndexedDB of the current page: list databases and stores, read records from a store, or delete a database.", {
		action: z.enum(["list", "read", "delete"]),
		database: z.string().optional(),
		store: z.string().optional(),
		limit: z.number().int().optional().describe("read: default 50"),
		tabId,
	}, async ({ action, database, store, limit = 50, tabId }) => {
		const page = await bm.page(tabId);
		const r = await page.evaluate(async (a) => {
			const open = (name) => new Promise((res, rej) => {
				const req = indexedDB.open(name);
				req.onsuccess = () => res(req.result);
				req.onerror = () => rej(req.error);
			});
			const done = (req) => new Promise((res, rej) => {
				req.onsuccess = () => res(req.result);
				req.onerror = () => rej(req.error);
			});
			if (a.action === "list") {
				const out = [];
				for (const d of await indexedDB.databases()) {
					const db = await open(d.name);
					const stores = [];
					for (const s of db.objectStoreNames) {
						const os = db.transaction(s, "readonly").objectStore(s);
						stores.push({ name: s, keyPath: os.keyPath, indexes: [...os.indexNames], count: await done(os.count()) });
					}
					db.close();
					out.push({ name: d.name, version: d.version, stores });
				}
				return out;
			}
			if (a.action === "delete") {
				await done(indexedDB.deleteDatabase(a.database));
				return `Deleted ${a.database}`;
			}
			const db = await open(a.database);
			const os = db.transaction(a.store, "readonly").objectStore(a.store);
			const rows = [];
			await new Promise((res, rej) => {
				const c = os.openCursor();
				c.onsuccess = () => {
					const cur = c.result;
					if (!cur || rows.length >= a.limit) return res();
					let v = cur.value;
					try {
						v = JSON.parse(JSON.stringify(v));
					} catch {
						v = String(v);
					}
					rows.push({ key: cur.key, value: v });
					cur.continue();
				};
				c.onerror = () => rej(c.error);
			});
			db.close();
			return rows;
		}, { action, database, store, limit });
		return text(r);
	});

	tool("clear_site_data", "Wipe stored data for a site (default: the tab's origin) or the HTTP cache for the whole browser.", {
		origin: z.string().optional(),
		types: z.array(z.enum(["cookies", "local_storage", "indexeddb", "cache_storage", "service_workers", "file_systems", "websql", "shader_cache", "all"])).optional().describe("Default all"),
		httpCache: z.boolean().optional().describe("Also clear the browser HTTP cache"),
		tabId,
	}, async ({ origin, types = ["all"], httpCache, tabId }) => {
		const page = await bm.page(tabId);
		const o = origin ?? new URL(page.url()).origin;
		const s = await bm.cdp(page);
		await s.send("Storage.clearDataForOrigin", { origin: o, storageTypes: types.join(",") });
		if (httpCache) await s.send("Network.clearBrowserCache");
		return text(`Cleared ${types.join(", ")} for ${o}${httpCache ? " and the HTTP cache" : ""}.`);
	});
}
