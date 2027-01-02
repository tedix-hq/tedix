import { isSecretField } from "@tedix/api-contract/utils/browser-secret-field";
import { z } from "zod";

const INTERACTION_TOOLS = [
	"browser_open",
	"browser_click",
	"browser_type",
	"browser_screenshot",
];

export function isBrowserInteractionTool(name: string): boolean {
	return INTERACTION_TOOLS.includes(name);
}

export const browserScreenshotResult = z.object({
	type: z.literal("browser_screenshot"),
	mediaType: z.literal("image/jpeg"),
	data: z.string().min(1).max(1_000_000),
	page: z.string(),
});

export type BrowserInteractionAction =
	| { kind: "open"; url: string }
	| { kind: "click"; tabId: string; selector: string }
	| { kind: "type"; tabId: string; selector: string; text: string }
	| { kind: "screenshot"; tabId: string; waitForSelector?: string };

/**
 * Functions evaluated inside the page. `summary` describes the page with a
 * working CSS selector for each control, so the model does not have to
 * discover the DOM; `prepare` checks the element a click or text entry
 * targets and reports how the caller should carry it out.
 */
export const BROWSER_PAGE_SOURCE = String.raw`
const secret = (${isSecretField.toString()});
const sensitive = (e) => e.matches("input, textarea, select, [contenteditable]") && secret(e, new WeakSet());
const visible = (e) => e.getClientRects().length > 0;
const unique = (s) => { try { return document.querySelectorAll(s).length === 1; } catch { return false; } };
const attribute = (tag, name, value) => tag + "[" + name + '="' + CSS.escape(value) + '"]';
const selectorOf = (e) => {
	const tag = e.localName;
	const type = e.getAttribute("type");
	const options = [];
	if (e.id) options.push("#" + CSS.escape(e.id));
	const name = e.getAttribute("name");
	if (name) {
		options.push(attribute(tag, "name", name));
		const value = e.type === "radio" ? e.getAttribute("value") : null;
		if (value !== null) options.push(attribute(tag, "name", name) + attribute("", "value", value));
	}
	if (type) options.push(attribute(tag, "type", type));
	if (tag === "a") options.push(attribute(tag, "href", e.getAttribute("href")));
	options.push(tag);
	for (const option of options) if (unique(option)) return option;
	const path = [];
	for (let node = e; node.parentElement; node = node.parentElement)
		path.unshift(node.localName + ":nth-child(" + (Array.prototype.indexOf.call(node.parentElement.children, node) + 1) + ")");
	return path.join(" > ");
};
const short = (text) => String(text || "").trim().replace(/\s+/g, " ").slice(0, 80);
// A wrapping label's own words, without the text of the control inside it.
const labelText = (label) => {
	const copy = label.cloneNode(true);
	copy.querySelectorAll("select, textarea, button").forEach((inner) => inner.remove());
	return copy.textContent;
};
const control = (e) => {
	const tag = e.localName;
	const type = tag === "input" ? e.type : undefined;
	const label = short(
		e.getAttribute("aria-label") || (e.labels && e.labels[0] && labelText(e.labels[0])) || e.getAttribute("placeholder") ||
		(tag === "select" ? "" : e.innerText) || e.getAttribute("title") || e.getAttribute("name") ||
		(/^(submit|button|reset)$/.test(type || "") ? e.value : "")
	);
	const row = { selector: selectorOf(e), kind: type ? tag + ":" + type : tag, label };
	if (type === "checkbox" || type === "radio") row.checked = e.checked;
	else if (tag === "select") {
		row.value = short(e.selectedOptions[0] && e.selectedOptions[0].label);
		row.options = Array.from(e.options).slice(0, 20).map((o) => short(o.label));
	}
	return row;
};
const summary = () => {
	const list = (query, limit) => Array.from(document.querySelectorAll(query)).filter(visible).slice(0, limit).map(control).filter((row) => row.selector.length <= 300);
	return JSON.stringify({
		url: location.href.slice(0, 2000),
		title: document.title.slice(0, 300),
		text: (document.body ? document.body.innerText : "").slice(0, 4000),
		controls: list("input:not([type=hidden]), textarea, select, button, [role=button]", 40).concat(list("a[href]", 15)),
	});
};
const prepare = (action) => {
	const e = document.querySelector(action.selector);
	if (!e) throw new Error("No element matches this selector. Use a selector from the page's controls list.");
	if (e.matches(":disabled")) throw new Error("This element is disabled.");
	e.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
	const bounds = e.getBoundingClientRect();
	const x = (Math.max(0, bounds.left) + Math.min(innerWidth, bounds.right)) / 2;
	const y = (Math.max(0, bounds.top) + Math.min(innerHeight, bounds.bottom)) / 2;
	if (!visible(e) || !e.contains(document.elementFromPoint(x, y))) throw new Error("This element is not visible or is covered by another element.");
	const tag = e.localName;
	if (sensitive(e) || (e instanceof HTMLLabelElement && e.control && sensitive(e.control)))
		throw new Error("A person enters passwords, codes and card details. Call request_browser_takeover.");
	if (action.kind === "click") {
		if (tag === "select") throw new Error("Choose a dropdown option with browser_type and the option's label.");
		if (window.__tedixLeaving === undefined) addEventListener("beforeunload", () => { window.__tedixLeaving = true; });
		window.__tedixLeaving = false;
		return { x, y };
	}
	const changed = () => {
		e.dispatchEvent(new Event("input", { bubbles: true }));
		e.dispatchEvent(new Event("change", { bubbles: true }));
		return { done: true };
	};
	if (tag === "select") {
		const wanted = action.text.trim().toLowerCase();
		const option = Array.from(e.options).find((o) => o.value === action.text || o.label.trim().toLowerCase() === wanted);
		if (!option || option.disabled) throw new Error("No option has this label. Options: " + Array.from(e.options).slice(0, 20).map((o) => short(o.label)).join(" | "));
		e.value = option.value;
		return changed();
	}
	const type = tag === "input" ? e.type : tag === "textarea" ? "text" : "";
	if (e.readOnly) throw new Error("This field is read-only.");
	if (/^(text|search|email|url|tel)$/.test(type)) {
		e.focus();
		if (document.activeElement !== e || sensitive(e)) throw new Error("This field cannot take focus safely.");
		e.select();
		if (document.activeElement !== e || sensitive(e)) throw new Error("This field changed before typing.");
		if (!document.execCommand("insertText", false, action.text))
			throw new Error("This field did not accept the text.");
		return { done: true };
	}
	if (/^(number|date|time|datetime-local|month|week|range|color)$/.test(type)) {
		const set = (value) => Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(e, value);
		const previous = e.value;
		set(action.text);
		if (e.value === "") {
			set(previous);
			throw new Error("This " + type + " field rejected the value. Use its standard format, for example 2026-12-31 for a date, 14:30 for a time or 42 for a number.");
		}
		return changed();
	}
	throw new Error("This element does not take text. Use browser_click for buttons, checkboxes and radio buttons.");
};
`;

/**
 * The sandbox program behind every plain tool. `call`, `attach` and
 * `promote` are the session mode's connector functions; `action` is the
 * validated tool input. Both are embedded as data, never as code.
 */
const PROGRAM = String.raw`
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// Chromium replaces the execution context while a page navigates; an error
// the page itself threw is never that.
const navigating = (error) => !error.fromPage && /context|navigat|detached|target closed/i.test(String(error));
const opening = action.kind === "open";
const target = opening ? (await call({ method: "Target.createTarget", params: { url: "about:blank" } })).targetId : action.tabId;
try {
	const { sessionId } = await attach({ targetId: target });
	const send = (method, params) => call({ method, params, sessionId });
	const evaluate = async (expression) => {
		const reply = await send("Runtime.evaluate", { expression: "(() => { return " + expression + "; })()", returnByValue: true });
		if (!reply.exceptionDetails) return reply.result.value;
		throw Object.assign(new Error(reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text), { fromPage: true });
	};
	const inPage = (expression) => evaluate("(() => {" + pageSource + "\nreturn " + expression + "; })()");
	const settled = async (waitFor) => {
		const ready = "location.href !== 'about:blank' && document.readyState !== 'loading' && (" + (waitFor ? "document.querySelector(" + JSON.stringify(waitFor) + ")?.getClientRects().length > 0" : "true") + ")";
		for (let attempt = 0; attempt < 60; attempt++) {
			try {
				if (await evaluate(ready)) return await inPage("summary()");
			} catch (error) {
				if (!navigating(error)) throw error;
			}
			await pause(250);
		}
		throw new Error(waitFor ? "No visible element matched waitForSelector in time." : "The page did not finish loading in time.");
	};
	if (opening) {
		const navigation = await send("Page.navigate", { url: action.url });
		if (navigation.errorText || navigation.isDownload) throw new Error(navigation.errorText ?? "The URL started a download.");
		const page = await settled();
		await promote();
		return { tabId: target, page };
	}
	if (action.kind === "screenshot") {
		const page = await settled(action.waitForSelector);
		await send("Page.bringToFront", {});
		const { data } = await send("Page.captureScreenshot", { format: "jpeg", quality: 60 });
		if (data.length > 1000000) throw new Error("The screenshot exceeds the image size limit.");
		return { type: "browser_screenshot", mediaType: "image/jpeg", data, page };
	}
	const step = await inPage("prepare(" + JSON.stringify(action) + ")");
	if (action.kind === "type") {
		return { typed: true };
	}
	const point = { x: step.x, y: step.y, button: "left", clickCount: 1 };
	await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: step.x, y: step.y });
	await send("Input.dispatchMouseEvent", { type: "mousePressed", ...point });
	await send("Input.dispatchMouseEvent", { type: "mouseReleased", ...point });
	// A click that starts a navigation returns once the next page has loaded.
	let navigated = false;
	for (let attempt = 0; attempt < 60; attempt++) {
		await pause(150);
		let state = "leaving";
		try {
			state = await evaluate("window.__tedixLeaving === undefined ? (document.readyState === 'loading' ? 'leaving' : 'arrived') : window.__tedixLeaving ? 'leaving' : 'same'");
		} catch (error) {
			if (!navigating(error)) throw error;
		}
		navigated = navigated || state !== "same";
		if (state === "arrived" || (state === "same" && attempt >= 1)) break;
	}
	const page = await inPage("summary()").catch(() => null);
	return { clicked: true, navigated, page };
} catch (error) {
	if (opening) await call({ method: "Target.closeTarget", params: { targetId: target } }).catch(() => {});
	throw error;
}
`;

/** The connector each session mode exposes to browser_execute code. */
const CONNECTORS = {
	dynamic: {
		call: "(input) => cdp.send(input)",
		attach: "(input) => cdp.attachToTarget(input)",
		// A dynamic browser closes with its run unless the run keeps it.
		promote: "() => cdp.startSession()",
	},
	persistent: {
		call: "(input) => browser.cdp(input)",
		attach: "(input) => browser.attachToTarget(input)",
		promote: "async () => {}",
	},
};

export type BrowserInteractionMode = keyof typeof CONNECTORS;

export function browserInteractionProgram(
	mode: BrowserInteractionMode,
	action: BrowserInteractionAction,
): string {
	const { call, attach, promote } = CONNECTORS[mode];
	return `async () => { const call = ${call}; const attach = ${attach}; const promote = ${promote}; const action = ${JSON.stringify(action)}; const pageSource = ${JSON.stringify(BROWSER_PAGE_SOURCE)}; ${PROGRAM} }`;
}

export function browserScreenshotModelOutput({ output }: { output: unknown }) {
	const result = browserScreenshotResult.parse(output);
	return {
		type: "content" as const,
		value: [
			{ type: "text" as const, text: result.page },
			{
				type: "image-data" as const,
				data: result.data,
				mediaType: result.mediaType,
			},
		],
	};
}
