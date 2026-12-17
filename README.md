# chrome-mcp

MCP server that drives a dedicated Chrome profile through the DevTools protocol (puppeteer-core, uses the installed Chrome).

- Profile: `chrome-data/` (cookies and logins persist here)
- Downloads and PDFs: `downloads/`
- Saved screenshots: `screenshots/`

Chrome is started detached on debug port 9222 (other CDP tools can attach to it too) the first time a tool needs it, so it survives MCP restarts and the next session reconnects to it. `browser_close` quits it.

## Run

Double-click `start.cmd` to serve over HTTP on all interfaces (port 8765). It prints the local and LAN URLs and the token. Arguments pass through: `start.cmd --port 9000 --headless`.

```
node src/server.js                          # stdio (registered in Claude Code as chrome-mcp)
node src/server.js --headless               # no window
node src/server.js --http --port 8765                  # Streamable HTTP at http://127.0.0.1:8765/mcp
node src/server.js --http --host 0.0.0.0 --port 8765   # remote
```

The bearer token is fixed and lives in `token.txt`; clients send `Authorization: Bearer <token>`. `--token` or `MCP_TOKEN` override it. `GET /health` reports whether Chrome is up.

Environment overrides: `CHROME_PATH`, `CHROME_USER_DATA`, `CHROME_DOWNLOADS`, `CHROME_DEBUG_PORT`, `CHROME_HEADLESS`, `CHROME_ARGS`, `CHROME_NAV_TIMEOUT`, `MCP_HOST`, `MCP_PORT`, `MCP_TOKEN`, `CHROME_MCP_LOG=0` (silence the call log).

Every tool call is logged to the console (stderr): time, ✓ or ✗, tool, tab id, arguments, duration, and a short result line.

## Sessions (several agents at once)

Each agent starts with `session_create {name}`. That gives it a session id, a tab group id and a first tab id, and every page tool then takes that `tabId` (a string like `t-3fa21c`; there is no "active tab" any more). The group shows up in Chrome as a real named, coloured tab group.

- A session can hold several groups (`group_create`), and each group several tabs (`tab_new`). Links that open a new tab (target=_blank, window.open) join the opener's group automatically, and the tool that caused it reports the new tab id.
- Tabs open in the background and are driven there: clicks, typing, scrolling, screenshots, lazy loading and infinite scroll all work without focus. `tab_focus` brings one to the front for you to look at. `pretendVisible` (on `tab_new`, `session_create` or `tab_options`) also makes the page report itself visible, for sites that pause hidden tabs.
- Sessions are saved in `chrome-data/mcp-sessions.json`. `session_resume {sessionId or name}` picks one up after the agent, the MCP server or Chrome restarts. Tab ids stay the same: restored tabs are matched by URL, and any missing tab is reopened at its last URL.
- `tabs_list` without a session shows every browser tab; tabs outside any session have a `targetId` that `tab_adopt` takes into a session. `tab_close {keep:true}` and `session_close {keepTabs:true}` release tabs without closing them.
- `network_rules` apply to the session of the tab they were added through, so agents don't intercept each other's traffic.
- Several server processes (one per Claude Code window or agent) can share the browser; the session file is written under a lock.

Real tab groups come from a small helper extension (`extension/`) that the server loads over the debugging port. That needs Chrome started with `--enable-unsafe-extension-debugging`, which the server adds when it launches Chrome. If Chrome was started some other way, sessions still work and `session_create` says the tab groups are off until `browser_relaunch`.

## Tools (75)

| Group | Tools |
| --- | --- |
| Browser | browser_status, browser_launch, browser_close, browser_relaunch, browser_flags, window, permissions |
| Sessions and tabs | session_create, session_resume, session_list, session_close, group_create, group_update, tabs_list, tab_new, tab_adopt, tab_focus, tab_options, tab_close, tab_duplicate |
| Navigation | navigate, go_back, go_forward, reload (hard), history |
| Reading | browser_snapshot, get_text, get_html, query, inspect, accessibility_tree |
| Screenshot | screenshot: viewport, fullPage, element (+padding), region, `scale` up to 8 for real high-res detail, `labels` to draw refs, overlay/cursor on or off |
| Virtual cursor and input | cursor, click (buttons, double/triple, modifiers, holdMs), click_repeat, hover, mouse (move/down/up/hold/wheel), drag, tap, swipe, type (keys or insert), press_key (press/down/up/hold), scroll (js or wheel, until text/selector), fill_form, select_option, upload_file |
| Design | highlight (box model), guides, overlay (ruler, grid, crosshair, outlines, clear), measure, align_check, pick_color, inject_css |
| DevTools | evaluate (console helpers `$ $$ $x getEventListeners`, top-level await, DOM results come back as refs), add_init_script, wait_for, console_messages, cdp (any protocol command, with event capture), performance (metrics + web vitals, trace, coverage), dialogs |
| Network | network_requests, network_request_detail, network_export_har, network_conditions (offline, 3G/4G, custom, cache off), network_rules (block, mock, modify, delay), set_headers |
| Storage | cookies_get (page or whole profile), cookies_set, cookies_clear, storage, indexeddb, clear_site_data |
| Emulation | emulate: device presets, viewport/DPR/touch, user agent, dark mode, reduced motion, print, timezone, locale, geolocation, CPU throttle, vision deficiency, idle |
| Files | save_pdf, downloads |

`browser_snapshot` lists visible interactive elements with refs (`e12`, or `f1e3` inside iframe 1). Element tools take a ref or a Puppeteer selector (CSS, `::-p-text(…)`, `::-p-xpath(…)`, `::-p-aria(…)`, `pierce/…`); pointer tools also take `x`,`y` in viewport CSS px. `query`, `inspect` and `evaluate` hand out refs too.

Every mouse action moves a virtual cursor drawn on the page (pink arrow, ripple on click). `cursor settings` changes its speed (instant, fast, slow), colour and crosshair. All drawings live in a closed shadow root with pointer events off, so they never block clicks and stay out of snapshots; they work on strict-CSP pages.

Launch flags live in `flags.json` (switches, `--enable-features`, `--disable-features`, chrome://flags entries). `browser_flags` edits it and `browser_relaunch` applies it, restoring the open tabs (session tabs keep their ids).

Dialogs (alert/confirm/prompt) are answered automatically so they never hang the page; change the policy with `dialogs`.

## Test

`node test/smoke.js` runs a headless end-to-end check of every tool group against a local test page, plus two sessions working in parallel, a second server process resuming a session, and a browser restart, with a throwaway profile on port 9399; images land in `test/.out`. `node test/flags_check.js` checks flags and relaunch.
