import crypto from "node:crypto";
import fs from "node:fs";
import { config } from "./config.js";

export const GROUP_COLORS = ["blue", "red", "yellow", "green", "pink", "purple", "cyan", "orange", "grey"];

export const newId = (prefix) => `${prefix}-${crypto.randomBytes(3).toString("hex")}`;

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * Sessions, tab groups and tabs, persisted in the profile so they survive browser,
 * server and agent restarts. Several server processes (one per stdio client) share the
 * file, so every write happens under a lock directory and lands through an atomic rename.
 *
 * Shape: { sessions: [{ id, name, created, lastUsed, groups: [{ id, name, color, chromeGroupId }],
 *          tabs: [{ id, groupId, targetId, url, title, created, pretendVisible }] }] }
 */
export class SessionStore {
	constructor(file = config.sessionsFile) {
		this.file = file;
		this.lockDir = file + ".lock";
		this.cache = null;
		this.cacheMtime = 0;
	}

	read() {
		let mtime = 0;
		try {
			mtime = fs.statSync(this.file).mtimeMs;
		} catch {
			return { sessions: [] };
		}
		if (this.cache && mtime === this.cacheMtime) return this.cache;
		try {
			const data = JSON.parse(fs.readFileSync(this.file, "utf8"));
			data.sessions ??= [];
			this.cache = data;
			this.cacheMtime = mtime;
			return data;
		} catch {
			return this.cache ?? { sessions: [] };
		}
	}

	/** Run fn(data) under the lock on fresh data and save the result. fn must be synchronous. */
	update(fn) {
		this.#lock();
		try {
			this.cache = null;
			const data = structuredClone(this.read());
			const out = fn(data);
			const tmp = `${this.file}.${process.pid}.tmp`;
			fs.writeFileSync(tmp, JSON.stringify(data, null, "\t") + "\n");
			for (let i = 0; ; i++) {
				try {
					fs.renameSync(tmp, this.file);
					break;
				} catch (e) {
					if (i > 20) throw e;
					sleepSync(10);
				}
			}
			this.cache = null;
			return out;
		} finally {
			fs.rmSync(this.lockDir, { recursive: true, force: true });
		}
	}

	#lock() {
		const deadline = Date.now() + 10000;
		for (;;) {
			try {
				fs.mkdirSync(this.lockDir);
				return;
			} catch (e) {
				if (e.code !== "EEXIST") throw e;
				try {
					if (Date.now() - fs.statSync(this.lockDir).mtimeMs > 5000) fs.rmSync(this.lockDir, { recursive: true, force: true });
				} catch {}
				if (Date.now() > deadline) throw new Error(`Session store is locked (${this.lockDir}).`);
				sleepSync(15);
			}
		}
	}

	session(id, data = this.read()) {
		return data.sessions.find((s) => s.id === id || s.name === id) ?? null;
	}

	/** { session, group, tab } for a tab id, or null. */
	findTab(tabId, data = this.read()) {
		for (const session of data.sessions) {
			const tab = session.tabs.find((t) => t.id === tabId);
			if (tab) return { session, group: session.groups.find((g) => g.id === tab.groupId), tab };
		}
		return null;
	}

	findTarget(targetId, data = this.read()) {
		for (const session of data.sessions) {
			const tab = session.tabs.find((t) => t.targetId === targetId);
			if (tab) return { session, group: session.groups.find((g) => g.id === tab.groupId), tab };
		}
		return null;
	}

	/** { session, group } for a group id, or a session id (its first group). */
	findGroup({ groupId, sessionId }, data = this.read()) {
		for (const session of data.sessions) {
			if (groupId) {
				const group = session.groups.find((g) => g.id === groupId);
				if (group) return { session, group };
			} else if (session.id === sessionId || session.name === sessionId) {
				return { session, group: session.groups[0] };
			}
		}
		return null;
	}
}
