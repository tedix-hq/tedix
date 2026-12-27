import type { CdpConnection } from "agents/browser";
import {
	BROWSER_PAGE_SOURCE,
	type BrowserInteractionAction,
} from "./browser-interaction-program";
import {
	type BrowserSignInState,
	restoreCookies,
	restoreLocalStorage,
} from "./browser-sign-in-state";

/** A failure whose message was written here, so it is safe to show. */
export class SignedInPageError extends Error {}

/** A message from inside the page: shown only as untrusted text. */
export class SignedInPageRefusal extends Error {}

const TEXT_PAGE_CHARS = 8_000;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** Chromium replaces the execution context while a page navigates. */
const navigating = (error: unknown) =>
	!(error instanceof SignedInPageRefusal) &&
	/context|navigat|detached|target closed/i.test(String(error));

export interface SignedInPage {
	/** Put the kept cookies and local storage in place before the first page. */
	restore(state: BrowserSignInState): Promise<void>;
	/** Start loading an address without waiting for the page. */
	go(url: string): Promise<void>;
	open(url: string): Promise<string>;
	read(from: number): Promise<string>;
	click(selector: string): Promise<string>;
	type(selector: string, text: string): Promise<void>;
	/** Hosts this action tried to go to that the sign-in does not cover. */
	readonly blocked: ReadonlySet<string>;
	/** Pages on the site that this action tried to open in a new tab. */
	readonly newTabs: readonly string[];
}

/**
 * Drive the one tab of a browser that holds a person's sign-in. Tedix's own
 * fixed programs run in the page; a tedi supplies only an address, a selector
 * or text, passed as data. The tab stays on `allows` hosts, opens no other
 * tab, downloads nothing and answers no dialog.
 */
export async function attachSignedInPage(
	cdp: CdpConnection,
	allows: (url: string) => boolean,
): Promise<SignedInPage> {
	const { targetInfos } = await cdp.send("Target.getTargets", {});
	const pages = targetInfos.filter((target) => target.type === "page");
	const tab = pages.find((target) => allows(target.url)) ?? pages[0];
	if (!tab) throw new Error("The browser has no tab");
	const sessionId = await cdp.attachToTarget(tab.targetId);
	const send = ((method: string, params: object = {}) =>
		cdp.send(method, params, { sessionId })) as (
		method: string,
		params?: object,
	) => Promise<any>;
	const quietly = (sent: Promise<unknown>) => void sent.catch(() => undefined);
	const blocked = new Set<string>();
	const newTabs: string[] = [];
	const block = (url: string) => {
		if (URL.canParse(url)) blocked.add(new URL(url).hostname || "another page");
	};
	const { frameTree } = await send("Page.getFrameTree");
	const mainFrame: string = frameTree.frame.id;
	let seeding = false;

	cdp.on(
		"Fetch.requestPaused",
		({ params }) => {
			const { requestId, frameId, request } = params;
			if (frameId !== mainFrame)
				return quietly(send("Fetch.continueRequest", { requestId }));
			if (seeding)
				return quietly(
					send("Fetch.fulfillRequest", {
						requestId,
						responseCode: 200,
						responseHeaders: [{ name: "Content-Type", value: "text/html" }],
						body: "",
					}),
				);
			if (allows(request.url))
				return quietly(send("Fetch.continueRequest", { requestId }));
			block(request.url);
			// Aborted leaves the current page as it is.
			quietly(send("Fetch.failRequest", { requestId, errorReason: "Aborted" }));
		},
		{ sessionId },
	);
	cdp.on(
		"Page.javascriptDialogOpening",
		({ params }) =>
			quietly(
				send("Page.handleJavaScriptDialog", {
					accept: params.type === "beforeunload",
				}),
			),
		{ sessionId },
	);
	cdp.on(
		"Page.windowOpen",
		({ params: { url } }) => {
			if (allows(url)) newTabs.push(url);
			else block(url);
		},
		{ sessionId },
	);
	cdp.on("Target.targetCreated", ({ params: { targetInfo } }) => {
		if (targetInfo.type === "page" && targetInfo.targetId !== tab.targetId)
			quietly(
				cdp.send("Target.closeTarget", { targetId: targetInfo.targetId }),
			);
	});
	await Promise.all([
		send("Page.enable"),
		send("Fetch.enable", {
			patterns: [{ urlPattern: "*", resourceType: "Document" }],
		}),
		cdp.send("Browser.setDownloadBehavior", { behavior: "deny" }),
		cdp.send("Target.setDiscoverTargets", { discover: true }),
	]);

	const evaluate = async (expression: string): Promise<any> => {
		const reply = await send("Runtime.evaluate", {
			expression: `(() => { return ${expression}; })()`,
			returnByValue: true,
		});
		if (!reply.exceptionDetails) return reply.result.value;
		const thrown = String(
			reply.exceptionDetails.exception?.description ??
				reply.exceptionDetails.text,
		);
		throw new SignedInPageRefusal(
			thrown.split("\n", 1)[0]!.replace(/^(?:Uncaught )?Error: /, ""),
		);
	};
	const inPage = (expression: string) =>
		evaluate(`(() => {${BROWSER_PAGE_SOURCE}\nreturn ${expression}; })()`);

	const onSite = async () => {
		const url: unknown = await evaluate("location.href");
		if (typeof url === "string" && allows(url)) return;
		if (typeof url === "string") block(url);
		await send("Page.navigate", { url: "about:blank" });
		throw new SignedInPageError(leftSite(blocked));
	};
	/** Wait for the page, then describe it. Never describes another site. */
	const settled = async (
		describe: string,
		clicked = false,
	): Promise<string> => {
		for (let attempt = 0; attempt < 60; attempt++) {
			try {
				// `prepare` marks a page that a click made start leaving. One that
				// was stopped, or answered with a file, never finishes leaving.
				const stays = !clicked || blocked.size > 0 || attempt >= 40;
				const state = await evaluate(
					`location.href === "about:blank" || (${!stays} && window.__tedixLeaving) ? "loading" : document.readyState`,
				);
				if (
					state === "complete" ||
					(state === "interactive" && attempt >= 20)
				) {
					await onSite();
					return await inPage(describe);
				}
			} catch (error) {
				if (!navigating(error)) throw error;
			}
			await pause(250);
		}
		throw new SignedInPageError("The page did not finish loading in time.");
	};
	const prepare = async (action: BrowserInteractionAction) => {
		await onSite();
		return inPage(`prepare(${JSON.stringify(action)})`);
	};

	const go = async (url: string) => {
		const navigation = await send("Page.navigate", { url });
		if (blocked.size) throw new SignedInPageError(leftSite(blocked));
		if (navigation.isDownload)
			throw new SignedInPageError("This address starts a download.");
		if (navigation.errorText)
			throw new SignedInPageError("The site did not load.");
	};

	return {
		blocked,
		newTabs,
		async restore(state) {
			await restoreCookies(cdp, state);
			seeding = true;
			try {
				for (const entry of state.localStorage) {
					await send("Page.navigate", { url: `${entry.origin}/` });
					await restoreLocalStorage(cdp, sessionId, entry);
				}
			} finally {
				seeding = false;
			}
		},
		go,
		async open(url) {
			await go(url);
			return settled("summary()");
		},
		read: (from) =>
			settled(
				`(() => { const all = document.body ? document.body.innerText : ""; const page = JSON.parse(summary()); page.text = all.slice(${from}, ${from + TEXT_PAGE_CHARS}); if (all.length > ${from + TEXT_PAGE_CHARS}) page.nextFrom = ${from + TEXT_PAGE_CHARS}; return JSON.stringify(page); })()`,
			),
		async click(selector) {
			const { x, y } = await prepare({ kind: "click", tabId: "", selector });
			const point = { x, y, button: "left", clickCount: 1 };
			await send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
			await send("Input.dispatchMouseEvent", {
				type: "mousePressed",
				...point,
			});
			await send("Input.dispatchMouseEvent", {
				type: "mouseReleased",
				...point,
			});
			// Long enough for a click to start leaving the page.
			await pause(300);
			return settled("summary()", true);
		},
		async type(selector, text) {
			const step = await prepare({ kind: "type", tabId: "", selector, text });
			if (step.insert) await send("Input.insertText", { text });
		},
	};
}

function leftSite(blocked: ReadonlySet<string>): string {
	const to = [...blocked].join(", ") || "another page";
	return `The site sent the browser to ${to}, which this saved sign-in does not cover. The sign-in may have ended. Ask the person to open the site in the Browser tab, sign in and keep it again.`;
}
