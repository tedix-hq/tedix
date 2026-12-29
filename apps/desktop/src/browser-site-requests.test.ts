import { afterEach, expect, mock, setSystemTime, test } from "bun:test";
import { EventEmitter } from "node:events";
import type { Session, WebContents } from "electron";

mock.module("electron", () => ({
	app: {},
	Menu: {},
	shell: {},
	systemPreferences: {},
}));
const { guardSiteRequests, siteRequests } =
	await import("./browser-site-requests");

const address = "https://permission.site/";
function tab() {
	let shown = "";
	let focused = false;
	let request: Parameters<Session["setPermissionRequestHandler"]>[0] = null;
	const session = {
		isPersistent: () => false,
		setPermissionRequestHandler(handler: typeof request) {
			request = handler;
		},
		setPermissionCheckHandler() {},
	} as unknown as Session;
	const contents = Object.assign(new EventEmitter(), {
		ipc: Object.assign(new EventEmitter(), { handle() {} }),
		getURL: () => address,
		mainFrame: {},
		isDestroyed: () => false,
		setWindowOpenHandler() {},
		focus: () => (focused = true),
		session,
	});
	const page = contents as unknown as WebContents;
	const requests = siteRequests(page, {
		update(code) {
			if (code.includes("#ask-site")) shown = code;
		},
		onRow() {},
		window: () => {
			throw Error("Unexpected site menu");
		},
		tedi: () => null,
		pauseTedi() {},
		resumeTedi() {},
		tellTedi() {},
		maySend: () => false,
		canOpen: () => true,
		openTab: () => page,
		webPreferences: {},
	});
	guardSiteRequests(session);
	return {
		contents,
		shown: () => shown,
		allow() {
			setSystemTime(Date.now() + 600);
			requests.handle(new URL(/"(https:[^"]+do=yes)"/.exec(shown)![1]!));
		},
		permission: (name: "clipboard-read" | "notifications") =>
			new Promise<{ allowed: boolean; focused: boolean }>((resolve) => {
				request!(page, name, (allowed) => resolve({ allowed, focused }), {
					isMainFrame: true,
					requestingUrl: address,
				});
			}),
	};
}

afterEach(() => void setSystemTime());

test("the first clipboard grant returns focus before answering Chromium", async () => {
	const browser = tab();
	const read = browser.permission("clipboard-read");
	await Promise.resolve();
	expect(browser.shown()).toContain("wants to see what you copied");
	browser.allow();
	expect(await read).toEqual({ allowed: true, focused: true });
	expect((await browser.permission("clipboard-read")).allowed).toBe(true);
	expect(browser.shown()).not.toContain("wants to see what you copied");

	browser.contents.ipc.emit("browser-clipboard-read-failed", {
		senderFrame: browser.contents.mainFrame,
	});
	expect(browser.shown()).toContain("Click back into the page and try again");
});

test("a failed main-frame load removes the old site's refusal and its action", async () => {
	const browser = tab();
	expect((await browser.permission("notifications")).allowed).toBe(false);
	expect(browser.shown()).toContain("Open in system browser");

	const failed = "https://destination.invalid/";
	browser.contents.emit("did-fail-load", {}, -105, "DNS error", failed, false);
	browser.contents.emit("did-fail-load", {}, -3, "Aborted", failed, true);
	expect(browser.shown()).toContain("Open in system browser");

	browser.contents.emit("did-fail-load", {}, -105, "DNS error", failed, true);
	expect(browser.shown()).not.toContain("Open in system browser");
	expect(browser.shown()).not.toContain("send notifications");
	expect(browser.shown()).toContain('"#ask-site").hidden = true');
});
