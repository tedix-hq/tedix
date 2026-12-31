import assert from "node:assert/strict";
import { chromium, type Page, type WebSocketRoute } from "playwright";
import { fid, workspaceRow } from "../dev/local-fixtures/core";
import { tediChatConversationId } from "../src/lib/chat-tedi-conversations";
import type {
	ConversationSummary,
	WorkspaceChatClientMessage,
	WorkspaceChatLedgerEvent,
	WorkspaceChatServerMessage,
} from "../src/lib/workspace-chat-protocol";
import { startFixtureServer } from "./fixture-server";

const viewerId = "fixture-reader";
const shared = workspaceRow(fid("30", 1), "Launch project", "");
const personal = {
	...workspaceRow(fid("30", 80), "Private notes", ""),
	visibility: "private" as const,
	ownerUserId: viewerId,
};
const date = new Date().toISOString();
const parent: ConversationSummary = {
	id: fid("35", 1),
	title: "Release decision",
	updatedAt: date,
	lastTurnAt: date,
	tediId: null,
};
const parentAddress = tediChatConversationId(shared.id, parent.id);
const savedSideChat = {
	...parent,
	id: "saved-side-chat",
	title: "Saved side chat",
	sideChatParentId: parentAddress,
};

function completedTurn(
	conversationId: string,
	reply: string,
): WorkspaceChatLedgerEvent[] {
	const turn = { conversationId, turnId: `${conversationId}-turn`, at: date };
	return [
		{
			...turn,
			type: "turn.started",
			seq: 1,
			text: "A fixture question",
			authorId: viewerId,
			authorKind: "person",
		},
		{
			...turn,
			type: "assistant.done",
			seq: 2,
			messageId: `${conversationId}-reply`,
			text: reply,
		},
		{ ...turn, type: "turn.finished", seq: 3, status: "done", durationMs: 1 },
	];
}

async function mockWorkspaceChat(page: Page, browserChat = false) {
	const workspace = browserChat
		? { ...shared, visibility: "private" as const, ownerUserId: viewerId }
		: shared;
	const workspaces = [workspace, personal];
	const chats = new Map([
		[
			shared.id,
			{
				row: browserChat ? { ...parent, tediId: fid("10", 1) } : parent,
				ledger: completedTurn(parent.id, "Parent reply"),
			},
		],
		[
			personal.id,
			{
				row: savedSideChat,
				ledger: completedTurn(savedSideChat.id, "Side reply"),
			},
		],
	]);
	await page.route("**/api/rpc/osWorkspaces/workspaces/personal", (route) =>
		route.fulfill({
			json: { json: { workspace: personal, created: false, choices: [] } },
		}),
	);
	await page.route("**/api/rpc/osWorkspaces/workspaces/list", (route) =>
		route.fulfill({ json: { json: { items: workspaces, truncated: false } } }),
	);
	await page.route("**/api/rpc/osWorkspaces/workspaces/get", (route) => {
		const { workspaceId } = route.request().postDataJSON().json;
		const workspace = workspaces.find(({ id }) => id === workspaceId);
		return workspace
			? route.fulfill({ json: { json: { workspace } } })
			: route.fallback();
	});
	await page.route(
		`**/workspace/${personal.id}/chat?sideChatParentId=*`,
		(route) => route.fulfill({ json: [savedSideChat] }),
	);
	let openChatSocket: WebSocketRoute | undefined;
	await page.routeWebSocket(/\/workspace\/[^/]+\/chat(?:\?|$)/, (socket) => {
		const workspaceId = new URL(socket.url()).pathname.split("/")[2]!;
		const chat = chats.get(workspaceId);
		const send = (message: WorkspaceChatServerMessage) =>
			socket.send(JSON.stringify(message));
		socket.onMessage((data) => {
			const message = JSON.parse(String(data)) as WorkspaceChatClientMessage;
			if (message.type === "ping") send({ type: "pong" });
			if (message.type !== "subscribe") return;
			if (workspaceId === shared.id && message.conversationId === parent.id)
				openChatSocket = socket;
			const ledger = chat?.ledger ?? [];
			send({
				type: "hello",
				// The ledger tail is workspace-wide, even for an empty subscription.
				// A smaller value makes the client discard its cached state and resubscribe.
				cursor: ledger.at(-1)?.seq ?? 0,
				serverTime: date,
				conversations: chat ? [chat.row] : [],
				waiting: [],
				viewerId,
			});
			for (const event of ledger) {
				if (
					(message.conversationId === null ||
						event.conversationId === message.conversationId) &&
					event.seq > (message.cursor ?? 0)
				)
					send(event);
			}
			send({ type: "caught_up", conversationId: message.conversationId });
		});
	});
	return (message: WorkspaceChatServerMessage) => {
		assert(openChatSocket, "The active chat must be subscribed");
		openChatSocket.send(JSON.stringify(message));
	};
}

async function verifyBrowserPresentation(page: Page, url: string) {
	const send = await mockWorkspaceChat(page, true);
	let presentation: string | undefined;
	await page.route(`**/workspace/${shared.id}/chat`, async (route) => {
		if (route.request().method() !== "POST") return route.fallback();
		const { type, conversationId, command } = route.request().postDataJSON();
		if (type !== "cloud_browser") return route.fallback();
		assert.equal(conversationId, parent.id);
		assert.equal(
			command.type,
			"status",
			"The person never needs to open or give the browser",
		);
		const revision = presentation;
		await route.fulfill({
			json: revision
				? {
						state: "tedi",
						revision,
						presentationRevision: revision,
						...(command.connect &&
							command.viewRevision !== revision && {
								view: {
									url: `https://live.browser.run/ui/view?test=${revision}`,
									host: "example.com",
								},
							}),
					}
				: { state: "closed" },
		});
	});
	await page.route("https://live.browser.run/ui/view?test=*", (route) =>
		route.fulfill({
			contentType: "text/html",
			body: `<h1>${new URL(route.request().url()).searchParams.get("test")}</h1>`,
		}),
	);
	await page.goto(url);
	await page
		.locator('article.workspace-chat-turn[data-status="done"]')
		.getByText("Parent reply")
		.waitFor();
	const frame = page.locator('iframe[title="Cloud browser Live View"]');
	assert.equal(
		await frame.count(),
		0,
		"The panel starts with no presented page",
	);
	for (const title of ["First page beside chat", "Second page beside chat"]) {
		presentation = title.replaceAll(" ", "-");
		send({
			type: "browser.presentation",
			conversationId: parent.id,
			revision: presentation,
		});
		await frame.waitFor();
		await frame
			.contentFrame()
			.getByRole("heading", { name: presentation })
			.waitFor();
		await page.getByText("Parent reply", { exact: true }).waitFor();
		assert.equal(new URL(page.url()).pathname, new URL(url).pathname);
	}
}

const server = await startFixtureServer("/chat");
async function captureGermanPanel(page: Page, name: string, width: number) {
	const directory = process.env.TEDIX_CHAT_PANEL_PROOF_DIR;
	if (directory)
		await page.screenshot({ path: `${directory}/${name}-${width}.png` });
}

async function verifyGermanPanels(page: Page, width: number) {
	await mockWorkspaceChat(page);
	await page.route("**/api/rpc/userSettings/getPreferences", async (route) => {
		const response = await route.fetch();
		const body = await response.json();
		body.json.preferences.locale = "de-DE";
		await route.fulfill({ response, json: body });
	});
	await page.route("**/api/rpc/osWorkspaces/workspaces/readBrief", (route) =>
		route.fulfill({
			status: 403,
			json: { json: { code: "FORBIDDEN", message: "Fixture access denied" } },
		}),
	);
	await page.goto(
		`${server.origin}/chat?conversation=${encodeURIComponent(parentAddress)}`,
	);
	await page.getByText("Parent reply", { exact: true }).waitFor();
	if (width > 375) {
		await page
			.getByRole("button", { name: "Seitenleiste", exact: true })
			.click();
		const panel = page.getByRole("complementary", { name: "Seitenleiste" });
		await panel.getByRole("tab", { name: savedSideChat.title }).waitFor();
		await panel
			.getByRole("button", { name: "Seitenleiste vergrößern" })
			.click();
		await panel
			.getByRole("button", { name: "Seitenleiste wieder verkleinern" })
			.click();
		await panel.getByRole("button", { name: "Tab hinzufügen" }).click();
		for (const label of [
			"Dateien",
			"Änderungen",
			"Pull Request",
			"Verknüpfte Elemente",
			"Gerät",
			"Unteragenten",
			"Nebenchat",
		])
			await page.getByRole("menuitem", { name: label, exact: true }).waitFor();
		await page
			.getByText(
				"Hier erscheinen Dateien, die in diesem Chat erstellt oder verknüpft wurden.",
			)
			.waitFor();
		await captureGermanPanel(page, "seitenleiste", width);
		await page.keyboard.press("Escape");
		await panel.getByRole("button", { name: "Seitenleiste schließen" }).click();
	} else {
		await page.getByRole("button", { name: "Chat-Aktionen" }).click();
		await page.getByRole("menuitem", { name: "Nebenchat fortsetzen" }).click();
		const sideChat = page.getByRole("dialog", { name: savedSideChat.title });
		await sideChat.getByText("Side reply", { exact: true }).waitFor();
		await sideChat
			.getByRole("textbox", { name: "Nachricht im Nebenchat" })
			.waitFor();
		await captureGermanPanel(page, "nebenchat", width);
		await sideChat
			.getByRole("button", { name: "Schließen", exact: true })
			.click();
	}
	await page.getByRole("button", { name: "Chat-Aktionen" }).click();
	await page
		.getByRole("menuitem", { name: "Zusammenfassung", exact: true })
		.click();
	const summary = page.getByRole("dialog", { name: "Zusammenfassung" });
	await summary
		.getByText("Hier wartet nichts auf dich.", { exact: true })
		.waitFor();
	await summary.getByRole("tab", { name: "Gedächtnis", exact: true }).click();
	const error = summary.getByRole("alert");
	await error
		.getByText("Die gespeicherten Notizen konnten nicht geladen werden.")
		.waitFor();
	await error.getByRole("button", { name: "Erneut versuchen" }).waitFor();
	const bounds = await summary.boundingBox();
	assert(bounds && bounds.x >= -1 && bounds.x + bounds.width <= width + 1);
	await captureGermanPanel(page, "zusammenfassung", width);
	console.log(`PASS German chat panels and summary failure at ${width}px`);
}

try {
	const browser = await chromium.launch();
	try {
		for (const width of [1400, 375]) {
			const germanPage = await browser.newPage({
				viewport: { width, height: 900 },
				locale: "de-DE",
				hasTouch: width === 375,
			});
			try {
				await verifyGermanPanels(germanPage, width);
			} finally {
				await germanPage.close();
			}
		}
		if (!process.argv.includes("--german-copy")) {
			const page = await browser.newPage({
				viewport: { width: 1400, height: 900 },
			});
			const depthWarnings: string[] = [];
			const record = (message: string) => {
				if (message.includes("Maximum update depth exceeded"))
					depthWarnings.push(message);
			};
			page.on("console", (message) => record(message.text()));
			page.on("pageerror", (error) => record(error.message));
			await mockWorkspaceChat(page);
			await page.goto(
				`${server.origin}/chat?conversation=${encodeURIComponent(parentAddress)}`,
			);
			await page
				.locator('article.workspace-chat-turn[data-status="done"]')
				.getByText("Parent reply")
				.waitFor();
			await page
				.getByRole("button", { name: "Side panel", exact: true })
				.click();
			const panel = page.getByRole("complementary", { name: "Side panel" });
			const saved = panel.getByRole("tab", { name: savedSideChat.title });
			const sideReply = panel.getByText("Side reply", { exact: true });
			await saved.waitFor();
			await sideReply.waitFor();
			assert.deepEqual(depthWarnings, [], "opening the side panel");

			await panel.getByRole("button", { name: "Add a tab" }).click();
			await page
				.getByRole("menuitem", { name: "Side chat", exact: true })
				.click();
			await panel
				.getByRole("tab", { name: "Side chat", selected: true })
				.waitFor();
			await panel.getByRole("textbox", { name: "Message side chat" }).waitFor();
			await sideReply.waitFor({ state: "hidden" });
			assert.deepEqual(depthWarnings, [], "opening a new side chat");

			await saved.click({ button: "middle" });
			await saved.waitFor({ state: "detached" });
			await panel
				.getByRole("tab", { name: "Side chat", selected: true })
				.waitFor();

			await panel.getByRole("button", { name: "Add a tab" }).click();
			await page
				.getByRole("menuitem", { name: `Reopen ${savedSideChat.title}` })
				.click();
			await panel
				.getByRole("tab", { name: savedSideChat.title, selected: true })
				.waitFor();
			await sideReply.waitFor();
			assert.deepEqual(depthWarnings, [], "returning to the saved side tab");
			console.log(
				"PASS middle-click closes only the inactive side chat, which can reopen",
			);
			await page.close();
			for (const path of [
				`/workspace/${shared.id}?conversation=${parent.id}`,
				`/chat?conversation=${encodeURIComponent(parentAddress)}`,
			]) {
				const browserPage = await browser.newPage({
					viewport: { width: 1400, height: 900 },
				});
				try {
					await verifyBrowserPresentation(
						browserPage,
						`${server.origin}${path}`,
					);
					console.log(
						`PASS ${path.split("?")[0]} renders and updates the requested page beside chat without clicks`,
					);
				} finally {
					await browserPage.close();
				}
			}
		}
	} finally {
		await browser.close();
	}
} finally {
	await server.stop();
}
