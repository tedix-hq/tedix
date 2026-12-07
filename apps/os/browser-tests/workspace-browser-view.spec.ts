import assert from "node:assert/strict";
import { chromium } from "playwright";
import type { GuestBrowserView } from "@tedix/api-contract/schemas/tedi-guest-turn";
import { startFixtureServer } from "./fixture-server";

// Journey: someone follows their agent's live browser in workspace chat,
// opens the current tab in a new window, and sees the preview go away when
// the agent stops sharing.

const server = await startFixtureServer("/browser-tests/workspace-chat.html");
const browser = await chromium.launch({ headless: true });
try {
	const chat = await browser.newPage({ viewport: { width: 375, height: 844 } });
	const firstUrl = "https://live.browser.run/ui/view?tab=1";
	const nextUrl = "https://live.browser.run/ui/view?tab=2";
	await chat.context().route("https://live.browser.run/ui/view?*", (route) =>
		route.fulfill({
			contentType: "text/html",
			body: `<h1>Browser tab ${new URL(route.request().url()).searchParams.get("tab")}</h1>`,
		}),
	);
	let showBrowser: (view: GuestBrowserView | null) => void;
	await chat.routeWebSocket("**/workspace/fictional-workspace/chat", (socket) =>
		socket.onMessage((raw) => {
			if (JSON.parse(String(raw)).type !== "subscribe") return;
			const send = (value: unknown) => socket.send(JSON.stringify(value));
			const at = new Date().toISOString();
			const turn = { conversationId: "c1", turnId: "browser-turn" };
			send({
				type: "hello",
				waiting: [],
				conversations: [],
				cursor: 0,
				serverTime: at,
			});
			send({
				...turn,
				type: "turn.started",
				seq: 1,
				at,
				text: "Open the two pages",
				respondingTediId: "tedi-ops",
			});
			send({
				...turn,
				type: "turn.finished",
				seq: 2,
				at,
				status: "finished",
				durationMs: 120,
			});
			send({ type: "caught_up", conversationId: turn.conversationId });
			showBrowser = (view) => send({ ...turn, type: "browser.view", view });
			showBrowser({ url: firstUrl, host: "example.com" });
		}),
	);
	await chat.goto(`${server.origin}/browser-tests/workspace-chat.html`);
	const preview = chat.frameLocator("iframe[title^='Live browser view']");
	await preview.getByRole("heading", { name: "Browser tab 1" }).waitFor();
	showBrowser!({ url: nextUrl, host: "example.org" });
	await preview.getByRole("heading", { name: "Browser tab 2" }).waitFor();
	await chat.getByText("example.org", { exact: true }).waitFor();
	const link = chat.getByRole("link", { name: "Open live view" });
	const [liveView] = await Promise.all([
		chat.waitForEvent("popup"),
		link.click(),
	]);
	assert.equal(liveView.url(), nextUrl);
	await liveView.close();
	showBrowser!(null);
	await link.waitFor({ state: "detached" });
} finally {
	await browser.close();
	await server.stop();
}
console.log(
	"Workspace chat follows the live browser and opens its current tab.",
);
