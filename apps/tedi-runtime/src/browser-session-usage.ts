import type { BrowserSessionPolicy } from "@tedix/api-contract/schemas/tedi-browser-policy";
import type { ToolSet } from "ai";

/** Prefixed to the SDK notice so the model knows a login may be gone. */
export const BROWSER_RESTARTED_NOTE =
	"Browser was restarted; re-login may be needed (earlier tabs, cookies and logins are gone).";

/** Opening words of the restart notice the SDK's browserTool adds to a run. */
export const SDK_RESTARTED_NOTICE = "The browser was restarted";

/** Heading of the usage note prepended to browser_execute's description. */
const BROWSER_EXECUTE_USAGE_HEADING = "## Tedix browser usage";

const PREFER_QUICK_ACTIONS = `- To read a page at the requested URL, prefer the one-shot tools: browser_markdown({ url }) for text, browser_extract({ url, prompt, schema }) for structured fields, browser_links({ url }) for links, and browser_scrape({ url, selectors }) for elements. For a main heading, scrape ["h1, [role=heading][aria-level='1']", "title"] together and report the title separately if the heading is missing. To fill a form or click through a page, use browser_open, browser_click, browser_type and browser_screenshot. Use browser_execute only for actions those tools do not cover. Follow links only when asked.`;

const SIGN_IN_HANDOFF =
	'- For a page behind a sign-in, open its login page with browser_open, then call request_browser_takeover({ reason: "login", note }) and continue only after get_browser_takeover_status reports approved. Never type credentials.';

/**
 * Tedix rules for browser_execute. Persistent mode adds only the Tedix
 * parts: the SDK's own description documents its `browser` global. Dynamic
 * mode lists the exact `cdp` connector calls, so the model does not guess
 * CDP method names or spend calls on discovery.
 */
function browserExecuteUsage(
	mode: BrowserSessionPolicy["mode"],
	workspace: boolean,
): string {
	const browse = workspace
		? "- Use browser_scrape for signed-out page reads and browser_open to open a tab. For forms or clicking through pages, use browser_execute."
		: PREFER_QUICK_ACTIONS;
	const handoff = workspace
		? '- For a human handoff, call request_browser_takeover({ reason: "operator_takeover", note }) and point the person to the handoff panel. Keep Live View URLs and tokens out of chat.'
		: SIGN_IN_HANDOFF;
	const close = workspace
		? []
		: ["- Call browser_session_close when the task is done."];
	if (mode === "persistent") {
		return [BROWSER_EXECUTE_USAGE_HEADING, browse, handoff, ...close].join(
			"\n",
		);
	}
	return [
		`${BROWSER_EXECUTE_USAGE_HEADING} (verified calls: use them directly, without codemode.search, codemode.describe or cdp.spec())`,
		browse,
		"- browser_execute runs one async arrow function, async () => { ... }, that returns a small JSON value. Its only browser global is cdp, with exactly these calls: cdp.send({ method, params, sessionId }) and cdp.attachToTarget({ targetId }), which returns { sessionId }. Method names are standard CDP: Target.createTarget, Page.navigate, Runtime.evaluate. There is no cdp.navigate, cdp.click, page or document object: click, type and read inside the page with Runtime.evaluate and params { expression, returnByValue: true, awaitPromise: true }; the value is at result.value.",
		"- Do a whole flow (open, click, read) in one browser_execute run: the browser closes when the run ends unless that run calls cdp.startSession().",
		`${handoff} A page opened with browser_execute instead needs cdp.startSession() in that run.`,
		...close,
		"",
		"Example: navigate the interactive session and check which page loaded.",
		"async () => {",
		'  const { targetId } = await cdp.send({ method: "Target.createTarget", params: { url: "about:blank" } });',
		"  const { sessionId } = await cdp.attachToTarget({ targetId });",
		"  const js = async (expression) => {",
		'    const r = await cdp.send({ method: "Runtime.evaluate", params: { expression, returnByValue: true, awaitPromise: true }, sessionId });',
		"    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);",
		"    return r.result.value;",
		"  };",
		'  const nav = await cdp.send({ method: "Page.navigate", params: { url: "https://example.com" }, sessionId });',
		"  if (nav.errorText) throw new Error(nav.errorText);",
		"  for (let i = 0; i < 60; i++) {",
		'    const page = await js("new Promise(r => setTimeout(() => r({ url: location.href, title: document.title, ready: document.readyState }), 250))").catch(() => null);',
		'    if (page?.ready === "complete" && /^https?:/.test(page.url)) return { url: page.url, title: page.title };',
		"  }",
		'  throw new Error("page did not finish loading");',
		"}",
	].join("\n");
}

/** Prepend the usage note to the SDK's browser_execute description. */
export function withBrowserExecuteUsage(
	tools: ToolSet,
	mode: BrowserSessionPolicy["mode"],
	workspace = false,
): ToolSet {
	const execute = tools.browser_execute;
	if (!execute) return tools;
	const usage = browserExecuteUsage(mode, workspace);
	const sdk = workspace && mode === "dynamic" ? undefined : execute.description;
	return {
		...tools,
		browser_execute: {
			...execute,
			description:
				typeof sdk === "function"
					? (options: Parameters<typeof sdk>[0]) =>
							`${usage}\n\n${sdk(options)}`
					: `${usage}\n\n${sdk ?? ""}`,
		} as ToolSet[string],
	};
}
