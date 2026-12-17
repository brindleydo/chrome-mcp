import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function findChrome() {
	const candidates = [
		process.env.CHROME_PATH,
		"C:/Program Files/Google/Chrome/Application/chrome.exe",
		"C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
		process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "Google/Chrome/Application/chrome.exe"),
		"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
		"/usr/bin/google-chrome",
		"/usr/bin/chromium",
	].filter(Boolean);
	return candidates.find((p) => fs.existsSync(p)) ?? candidates[0];
}

function arg(name) {
	const i = process.argv.indexOf(`--${name}`);
	if (i === -1) return undefined;
	const v = process.argv[i + 1];
	return v && !v.startsWith("--") ? v : "true";
}

// Fixed HTTP bearer token, kept in token.txt next to package.json.
function readToken() {
	try {
		return fs.readFileSync(path.join(ROOT, "token.txt"), "utf8").trim();
	} catch {
		return "";
	}
}

const bool = (v, d) => (v == null ? d : ["1", "true", "yes", "on"].includes(String(v).toLowerCase()));

export const config = {
	chromePath: findChrome(),
	userDataDir: path.resolve(process.env.CHROME_USER_DATA ?? path.join(ROOT, "chrome-data")),
	downloadDir: path.resolve(process.env.CHROME_DOWNLOADS ?? path.join(ROOT, "downloads")),
	screenshotDir: path.resolve(path.join(ROOT, "screenshots")),
	flagsFile: path.join(ROOT, "flags.json"),
	extensionDir: path.join(ROOT, "extension"),
	debugPort: Number(arg("debug-port") ?? process.env.CHROME_DEBUG_PORT ?? 9222),
	headless: bool(arg("headless") ?? process.env.CHROME_HEADLESS, false),
	extraArgs: (process.env.CHROME_ARGS ?? "").split(" ").filter(Boolean),
	navTimeout: Number(process.env.CHROME_NAV_TIMEOUT ?? 30000),

	http: bool(arg("http"), false),
	host: arg("host") ?? process.env.MCP_HOST ?? "127.0.0.1",
	port: Number(arg("port") ?? process.env.MCP_PORT ?? 8765),
	token: arg("token") ?? process.env.MCP_TOKEN ?? readToken(),
};

// Sessions belong to the profile, so they live inside it.
config.sessionsFile = path.join(config.userDataDir, "mcp-sessions.json");
