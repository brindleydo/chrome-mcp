/**
 * Runs inside each frame. Walks the DOM (including open shadow roots), tags
 * visible interactive elements with a stable data-mcp-ref number and returns
 * an indented outline. Refs survive across snapshots as long as the element
 * stays in the DOM.
 */
export function snapshotInFrame(opts) {
	const { prefix, includeText, viewportOnly, maxTextLen } = opts;
	const w = window;
	w.__mcpRefSeq = w.__mcpRefSeq || 0;

	const INTERACTIVE_TAGS = new Set(["A", "BUTTON", "INPUT", "SELECT", "TEXTAREA", "SUMMARY", "DETAILS", "OPTION", "LABEL", "VIDEO", "AUDIO", "IFRAME"]);
	const INTERACTIVE_ROLES = new Set(["button", "link", "checkbox", "radio", "tab", "menuitem", "menuitemcheckbox", "menuitemradio", "option", "switch", "combobox", "textbox", "searchbox", "slider", "spinbutton", "treeitem", "gridcell", "listbox"]);
	const SKIP = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "SVG", "HEAD", "META", "LINK"]);
	const vw = innerWidth;
	const vh = innerHeight;
	const lines = [];

	const clip = (s, n = 80) => {
		s = (s || "").replace(/\s+/g, " ").trim();
		return s.length > n ? s.slice(0, n - 1) + "…" : s;
	};

	function isVisible(el) {
		const r = el.getBoundingClientRect();
		if (r.width === 0 && r.height === 0) return false;
		const s = getComputedStyle(el);
		if (s.visibility === "hidden" || s.display === "none" || Number(s.opacity) === 0) return false;
		if (viewportOnly && (r.bottom < 0 || r.right < 0 || r.top > vh || r.left > vw)) return false;
		return true;
	}

	function isInteractive(el) {
		if (INTERACTIVE_TAGS.has(el.tagName)) {
			if (el.tagName === "A") return el.hasAttribute("href");
			if (el.tagName === "LABEL") return false;
			if (el.tagName === "INPUT" && el.type === "hidden") return false;
			return true;
		}
		const role = el.getAttribute("role");
		if (role && INTERACTIVE_ROLES.has(role)) return true;
		if (el.isContentEditable && el.getAttribute("contenteditable") !== null) return true;
		if (el.hasAttribute("onclick")) return true;
		const ti = el.getAttribute("tabindex");
		if (ti !== null && ti !== "-1") return true;
		try {
			if (getComputedStyle(el).cursor === "pointer" && !el.parentElement?.closest("a,button,[role=button]")) {
				const pc = el.parentElement && getComputedStyle(el.parentElement).cursor;
				return pc !== "pointer";
			}
		} catch {}
		return false;
	}

	function roleOf(el) {
		const role = el.getAttribute("role");
		if (role) return role;
		switch (el.tagName) {
			case "A": return "link";
			case "BUTTON": case "SUMMARY": return "button";
			case "SELECT": return el.multiple ? "listbox" : "combobox";
			case "TEXTAREA": return "textbox";
			case "OPTION": return "option";
			case "IFRAME": return "iframe";
			case "VIDEO": return "video";
			case "AUDIO": return "audio";
			case "DETAILS": return "group";
			case "INPUT": {
				const t = el.type;
				if (["button", "submit", "reset", "image"].includes(t)) return "button";
				if (t === "checkbox" || t === "radio") return t;
				if (t === "range") return "slider";
				if (t === "number") return "spinbutton";
				if (t === "search") return "searchbox";
				if (t === "file") return "file";
				return "textbox";
			}
		}
		if (el.isContentEditable) return "textbox";
		return "clickable";
	}

	function nameOf(el) {
		const aria = el.getAttribute("aria-label");
		if (aria) return clip(aria);
		const lb = el.getAttribute("aria-labelledby");
		if (lb) {
			const t = lb.split(/\s+/).map((id) => el.getRootNode().getElementById?.(id)?.textContent || "").join(" ");
			if (t.trim()) return clip(t);
		}
		if (el.labels && el.labels.length) return clip(el.labels[0].innerText);
		if (el.tagName === "IMG" || (el.tagName === "INPUT" && el.type === "image")) return clip(el.alt);
		if (el.tagName === "INPUT" && ["button", "submit", "reset"].includes(el.type)) return clip(el.value);
		if (el.tagName === "SELECT" || el.tagName === "TEXTAREA") return clip(el.getAttribute("title") || el.getAttribute("placeholder") || el.name || "");
		const txt = el.innerText;
		if (txt && txt.trim()) return clip(txt);
		const img = el.querySelector?.("img[alt]");
		if (img?.alt) return clip(img.alt);
		return clip(el.getAttribute("title") || el.getAttribute("placeholder") || "");
	}

	function describe(el) {
		let n = el.getAttribute("data-mcp-ref");
		if (!n) {
			n = String(++w.__mcpRefSeq);
			el.setAttribute("data-mcp-ref", n);
		}
		const role = roleOf(el);
		let s = `[${prefix}${n}] ${role}`;
		const name = nameOf(el);
		if (name) s += ` "${name}"`;
		const extras = [];
		if (el.tagName === "INPUT" || el.tagName === "TEXTAREA") {
			if (el.type === "checkbox" || el.type === "radio") extras.push(el.checked ? "checked" : "unchecked");
			else if (el.type === "password") extras.push(el.value ? "value=****" : "empty");
			else if (el.type !== "file") {
				if (el.value) extras.push(`value="${clip(el.value, 60)}"`);
				else if (el.placeholder) extras.push(`placeholder="${clip(el.placeholder, 40)}"`);
			}
			if (el.type && !["text", "textarea", "checkbox", "radio", "submit", "button"].includes(el.type)) extras.push(`type=${el.type}`);
		} else if (el.tagName === "SELECT") {
			const sel = [...el.selectedOptions].map((o) => clip(o.text, 40));
			extras.push(`selected="${sel.join(", ")}"`);
			extras.push(`options=[${[...el.options].slice(0, 15).map((o) => `"${clip(o.text, 30)}"`).join(", ")}${el.options.length > 15 ? ", …" : ""}]`);
		} else if (el.tagName === "A") {
			const href = el.getAttribute("href");
			if (href && !href.startsWith("javascript:")) extras.push(`href="${clip(href, 100)}"`);
		}
		const ac = el.getAttribute("aria-checked");
		if (ac) extras.push(`checked=${ac}`);
		const ae = el.getAttribute("aria-expanded");
		if (ae) extras.push(`expanded=${ae}`);
		if (el.getAttribute("aria-selected") === "true") extras.push("selected");
		if (el.disabled || el.getAttribute("aria-disabled") === "true") extras.push("disabled");
		if (document.activeElement === el) extras.push("focused");
		if (extras.length) s += " " + extras.join(" ");
		return s;
	}

	function ownText(el) {
		let t = "";
		for (const c of el.childNodes) if (c.nodeType === 3) t += c.textContent;
		return t.replace(/\s+/g, " ").trim();
	}

	function walk(node, depth) {
		const kids = node.shadowRoot ? [...node.shadowRoot.children, ...node.children] : [...node.children];
		for (const el of kids) {
			if (SKIP.has(el.tagName.toUpperCase())) continue;
			if (!isVisible(el)) {
				// Fixed/absolute children of a zero-size wrapper can still be visible.
				if (getComputedStyle(el).display !== "none") walk(el, depth);
				continue;
			}
			const pad = "  ".repeat(depth);
			if (isInteractive(el)) {
				lines.push(pad + describe(el));
				// Descend for nested controls but don't repeat plain text already used as the name.
				if (el.tagName !== "SELECT") walk(el, depth + 1);
				continue;
			}
			const h = /^H([1-6])$/.exec(el.tagName);
			if (h) {
				lines.push(`${pad}heading(${h[1]}) "${clip(el.innerText, 120)}"`);
				continue;
			}
			if (el.tagName === "IMG" && el.alt) lines.push(`${pad}img "${clip(el.alt)}"`);
			if (includeText) {
				const t = ownText(el);
				if (t.length > 1 && !el.closest("[data-mcp-ref]")) lines.push(`${pad}text "${clip(t, maxTextLen)}"`);
			}
			walk(el, depth);
		}
	}

	if (document.body) walk(document.body, 0);
	return {
		url: location.href,
		title: document.title,
		scroll: { x: Math.round(scrollX), y: Math.round(scrollY), height: document.documentElement.scrollHeight, viewport: [vw, vh] },
		lines,
	};
}
