// Checks browser_flags + browser_relaunch on the throwaway profile; restores flags.json afterwards.
import fs from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const had = fs.existsSync("flags.json") ? fs.readFileSync("flags.json", "utf8") : null;
const client = new Client({ name: "flags", version: "1" });
await client.connect(new StdioClientTransport({ command: "node", args: ["src/server.js", "--headless", "--debug-port", "9399"], stderr: "inherit", env: { ...process.env, CHROME_USER_DATA: "test/.profile" } }));
let TAB;
const call = async (name, args = {}) => (await client.callTool({ name, arguments: TAB && !["browser_flags", "browser_close", "session_close"].includes(name) ? { tabId: TAB, ...args } : args })).content.map((c) => c.text).join("");
fs.rmSync("test/.profile/mcp-sessions.json", { force: true });
try {
	TAB = JSON.parse(await call("session_create", { name: "flags" })).tabId;
	console.log(await call("browser_flags", { args: ["--lang=vi"], enableFeatures: ["WebMachineLearningNeuralNetwork"], labs: ["smooth-scrolling@2"], apply: true }));
	await call("navigate", { url: "chrome://version" });
	const cmd = await call("get_text", { selector: "#command_line" });
	console.log("command line has --lang=vi:", cmd.includes("--lang=vi"), "| enable-features:", cmd.includes("WebMachineLearningNeuralNetwork"));
	const ls = JSON.parse(fs.readFileSync("test/.profile/Local State", "utf8"));
	console.log("Local State labs:", ls.browser?.enabled_labs_experiments);
	console.log(await call("evaluate", { script: "navigator.language" }));
} finally {
	await call("session_close", { sessionId: "flags" });
	await call("browser_close");
	if (had == null) fs.rmSync("flags.json", { force: true });
	else fs.writeFileSync("flags.json", had);
	await client.close();
}
