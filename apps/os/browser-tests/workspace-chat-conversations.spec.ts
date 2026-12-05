import assert from "node:assert/strict";
import { chromium } from "playwright";
import { startFixtureServer } from "./fixture-server";

// Journey: on a phone, someone opens a workspace's conversation list while it
// is slow to load; it shows a loading placeholder (never the empty state), then
// they rename a chat from its row menu with focus in the name field, archive
// and restore it, find that a working chat cannot be deleted, and delete one
// after confirming. The empty-workspace state is covered by
// src/components/workspace-chat-conversations.test.tsx.
const server = await startFixtureServer(
	"/browser-tests/workspace-chat-conversations.html",
);
const browser = await chromium.launch({ headless: true });
const hoursAgo = (hours: number) =>
	new Date(Date.now() - hours * 3_600_000).toISOString();
try {
	const page = await browser.newPage({
		viewport: { width: 375, height: 844 },
		reducedMotion: "reduce",
	});
	page.setDefaultTimeout(10_000);
	const sent: Record<string, unknown>[] = [];
	let seq = 10;
	let launchTitle = "Plan the launch";
	let launchDeleted = false;
	let releaseInitialHello: (() => void) | null = null;
	const initialHelloGate = new Promise<void>((resolve) => {
		releaseInitialHello = resolve;
	});
	let helloReleased = false;
	await page.routeWebSocket(
		"**/workspace/fictional-workspace/chat",
		(socket) => {
			const event = (body: Record<string, unknown>) =>
				socket.send(
					JSON.stringify({
						seq: ++seq,
						at: new Date().toISOString(),
						...body,
					}),
				);
			socket.onMessage((raw) => {
				const frame = JSON.parse(String(raw));
				if (frame.type === "subscribe") {
					const sendHello = () => {
						socket.send(
							JSON.stringify({
								type: "hello",
								waiting: [],
								serverTime: new Date().toISOString(),
								cursor: seq,
								conversations: [
									{
										id: "c1",
										title: launchTitle,
										updatedAt: hoursAgo(0.1),
										lastTurnAt: hoursAgo(0.1),
										pendingApprovals: 1,
									},
									{
										id: "c2",
										title: "Draft the budget for the whole of next year",
										updatedAt: hoursAgo(24 * 30),
										lastTurnAt: hoursAgo(24 * 30),
										running: true,
									},
								].filter((row) => row.id !== "c1" || !launchDeleted),
								archived: [
									{
										id: "c3",
										title: "Old notes",
										updatedAt: hoursAgo(24 * 40),
										lastTurnAt: hoursAgo(24 * 40),
										archivedAt: hoursAgo(24),
									},
								],
							}),
						);
						socket.send(
							JSON.stringify({
								type: "caught_up",
								conversationId: frame.conversationId,
							}),
						);
					};
					if (helloReleased) {
						sendHello();
					} else {
						void initialHelloGate.then(sendHello);
					}
					return;
				}
				sent.push(frame);
				if (frame.type === "rename_conversation") {
					// A later chat on this page connects to the new name.
					launchTitle = frame.title;
					event({
						type: "conversation.updated",
						conversationId: frame.conversationId,
						title: frame.title,
					});
				}
				if (frame.type === "archive_conversation")
					event({
						type: "conversation.updated",
						conversationId: frame.conversationId,
						archivedAt: frame.archived ? new Date().toISOString() : null,
					});
				if (frame.type === "delete_conversation") {
					launchDeleted = true;
					socket.send(
						JSON.stringify({
							type: "conversation.deleted",
							conversationId: frame.conversationId,
							cursor: seq,
						}),
					);
				}
			});
		},
	);
	await page.goto(
		`${server.origin}/browser-tests/workspace-chat-conversations.html?theme=dark`,
	);
	// Slow initial load shows the loading placeholder and never flashes the empty state.
	await page.getByRole("status", { name: "Loading conversations" }).waitFor();
	assert.equal(
		await page.getByText("No conversations in this workspace yet").count(),
		0,
	);
	helloReleased = true;
	releaseInitialHello?.();
	const today = page.getByRole("region", { name: "Today" });
	await today.getByText("Plan the launch").waitFor();
	await page
		.getByRole("status", { name: "Loading conversations" })
		.waitFor({ state: "hidden" });
	await today.getByText("Needs you", { exact: true }).waitFor();
	await page
		.getByRole("region", { name: "Older", exact: true })
		.getByRole("img", { name: "Working" })
		.waitFor();
	assert.equal(await page.getByText("Old notes").count(), 0);

	// Rename from the row menu: the field keeps the focus after the menu closes.
	await page
		.getByRole("button", { name: "Actions for Plan the launch" })
		.click();
	await page.getByRole("menuitem", { name: "Rename" }).click();
	const name = page.getByRole("textbox", { name: "Conversation name" });
	await page.getByRole("menu").waitFor({ state: "hidden" });
	await name.and(page.locator(":focus")).waitFor();
	await page.keyboard.type("Launch plan");
	await page.keyboard.press("Enter");
	await today.getByText("Launch plan", { exact: true }).waitFor();
	assert.deepEqual(sent.at(-1), {
		type: "rename_conversation",
		conversationId: "c1",
		title: "Launch plan",
	});

	// Archive, find it under Archived, restore it.
	await page.getByRole("button", { name: "Actions for Launch plan" }).click();
	await page.getByRole("menuitem", { name: "Archive" }).click();
	await page.getByRole("button", { name: "Archived (2)" }).click();
	await page.getByText("Old notes").waitFor();
	await page.getByRole("button", { name: "Actions for Launch plan" }).click();
	await page.getByRole("menuitem", { name: "Restore" }).click();
	await page.getByRole("button", { name: "Conversations" }).click();
	await today.getByText("Launch plan", { exact: true }).waitFor();

	// A conversation that is working cannot be deleted from the menu.
	await page
		.getByRole("button", { name: /^Actions for Draft the budget/ })
		.click();
	assert.equal(
		await page
			.getByRole("menuitem", { name: "Delete" })
			.getAttribute("aria-disabled"),
		"true",
	);
	await page.keyboard.press("Escape");
	// Closing the menu returns focus to its button, whose tooltip can
	// cover the next row: close it before clicking there.
	await page.keyboard.press("Escape");
	await page.getByRole("tooltip").waitFor({ state: "hidden" });

	// Delete asks first, then the chat returns to the list without it.
	await page.getByRole("button", { name: "Actions for Launch plan" }).click();
	await page.getByRole("menuitem", { name: "Delete" }).click();
	const dialog = page.getByRole("alertdialog");
	assert.match(await dialog.innerText(), /This cannot be undone\./);
	await dialog.getByRole("button", { name: "Delete" }).click();
	await page
		.getByRole("button", { name: /^Actions for Draft the budget/ })
		.waitFor();
	assert.equal(await page.getByText("Launch plan", { exact: true }).count(), 0);
	assert.deepEqual(sent.at(-1), {
		type: "delete_conversation",
		conversationId: "c1",
	});
	assert(
		await page.evaluate(
			() => document.documentElement.scrollWidth <= innerWidth,
		),
		"conversation list must fit the phone viewport",
	);

	// Open recent chats from the same workspace through the global Chat list.
	const desktop = await browser.newPage({
		viewport: { width: 1280, height: 900 },
	});
	const workspaceId = "00000030-0000-4000-8000-000000000001";
	const conversations = (["Launch plan", "Budget plan"] as const).map(
		(title, index) => ({
			id: `00000031-0000-4000-8000-00000000000${index + 1}`,
			title,
			updatedAt: hoursAgo(0.1),
		}),
	);
	const subscriptions: { socket: number; conversationId: string }[] = [];
	let sockets = 0;
	await desktop.route("**/api/rpc/workspaceUnread/recentChats", (route) =>
		route.fulfill({
			json: {
				json: {
					chats: conversations.map(({ id, title, updatedAt }) => ({
						workspaceId,
						workspaceName: "Engineering",
						conversationId: id,
						title,
						lastMessageAt: updatedAt,
					})),
				},
			},
		}),
	);
	await desktop.route(
		"**/api/rpc/osWorkspaces/conversations/redirect",
		async (route) => {
			await Bun.sleep(400);
			await route.fulfill({ json: { json: { destination: null } } });
		},
	);
	await desktop.routeWebSocket(
		(url) => url.pathname === `/workspace/${workspaceId}/chat`,
		(socket) => {
			const instance = ++sockets;
			socket.onMessage((raw) => {
				const { type, conversationId } = JSON.parse(String(raw));
				if (type !== "subscribe") return;
				subscriptions.push({ socket: instance, conversationId });
				const send = (frame: object) => socket.send(JSON.stringify(frame));
				const conversation = conversations.find(
					({ id }) => id === conversationId,
				);
				send({
					type: "hello",
					waiting: [],
					serverTime: hoursAgo(0),
					cursor: 2,
					conversations,
				});
				if (conversation) {
					send({
						type: "ledger.page",
						conversationId,
						events: [
							{
								type: "turn.started",
								seq: conversations.indexOf(conversation) + 1,
								at: conversation.updatedAt,
								conversationId,
								turnId: conversationId,
								text: `History for ${conversation.title}`,
								authorId: "person",
								authorKind: "person",
							},
						],
						hasMore: false,
					});
				}
				send({ type: "caught_up", conversationId });
			});
		},
	);
	const launch = conversations[0]!;
	const budget = conversations[1]!;
	await desktop.goto(
		`${server.origin}/chat?conversation=ws:${workspaceId}:${launch.id}`,
	);
	await desktop
		.getByText(`History for ${launch.title}`, { exact: true })
		.waitFor();
	const initialSocket = subscriptions.at(-1)?.socket;
	const initialSocketCount = sockets;
	for (const { id, title } of [budget, launch, budget, launch]) {
		const redirectResponse = desktop.waitForResponse(
			"**/api/rpc/osWorkspaces/conversations/redirect",
		);
		await desktop
			.locator('[data-slot="chat-conversation-directory"]')
			.getByText(title, { exact: true })
			.click();
		await desktop.waitForURL(
			(url) =>
				url.searchParams.get("conversation") === `ws:${workspaceId}:${id}`,
		);
		await desktop.getByText(`History for ${title}`, { exact: true }).waitFor();
		await redirectResponse;
		await desktop.getByText(`History for ${title}`, { exact: true }).waitFor();
		assert.deepEqual(subscriptions.at(-1), {
			socket: initialSocket,
			conversationId: id,
		});
		assert.equal(
			sockets,
			initialSocketCount,
			"switching chats must not open another socket",
		);
	}
} finally {
	await browser.close();
	await server.stop();
}
console.log(
	"Workspace conversation rename, archive, restore and delete passed.",
);
