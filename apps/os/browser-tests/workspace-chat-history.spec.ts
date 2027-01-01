import assert from "node:assert/strict";
import { chromium, type Page } from "playwright";
import type {
	ConversationSummary,
	WorkspaceChatClientMessage,
	WorkspaceChatServerMessage,
} from "../src/lib/workspace-chat-protocol";
import { startFixtureServer } from "./fixture-server";

const workspaceId = "00000030-0000-4000-8000-000000000001";
const socketPath = `/workspace/${workspaceId}/chat`;
const oldestTitle = "First purchasing review";
const oldestReply = "The original purchasing review is complete.";

function chatId(index: number) {
	return `00000096-0000-4000-8000-${String(index).padStart(12, "0")}`;
}

function serveHistory(
	page: Page,
	count: number,
	connectionFailed: () => boolean,
) {
	const conversations: ConversationSummary[] = Array.from(
		{ length: count },
		(_, offset) => {
			const index = count - offset;
			const at = new Date(Date.UTC(2026, 0, index)).toISOString();
			return {
				id: chatId(index),
				title: index === 1 ? oldestTitle : `Purchasing review ${index}`,
				updatedAt: at,
				lastTurnAt: at,
			};
		},
	);
	const oldest = conversations.at(-1)!;
	return page.routeWebSocket(
		(url) => url.pathname === socketPath,
		(socket) => {
			socket.onMessage((raw) => {
				const message = JSON.parse(String(raw)) as WorkspaceChatClientMessage;
				const send = (frame: WorkspaceChatServerMessage) =>
					socket.send(JSON.stringify(frame));
				if (message.type === "ping") send({ type: "pong" });
				if (message.type !== "subscribe") return;
				if (connectionFailed()) {
					socket.close({ code: 1011, reason: "Sample connection failure" });
					return;
				}
				send({
					type: "hello",
					cursor: 3,
					serverTime: new Date().toISOString(),
					conversations,
					waiting: [],
					viewerId: "dev-operator",
				});
				if (message.conversationId === oldest.id && !message.cursor) {
					const turn = {
						at: oldest.updatedAt,
						conversationId: oldest.id,
						turnId: chatId(201),
					};
					send({
						...turn,
						type: "turn.started",
						seq: 1,
						text: "What happened in the first purchasing review?",
						authorId: "dev-operator",
						authorKind: "person",
					});
					send({
						...turn,
						type: "assistant.done",
						seq: 2,
						messageId: chatId(202),
						text: oldestReply,
					});
					send({
						...turn,
						type: "turn.finished",
						seq: 3,
						status: "done",
						durationMs: 0,
					});
				}
				send({ type: "caught_up", conversationId: message.conversationId });
			});
		},
	);
}

const server = await startFixtureServer("/");
try {
	const browser = await chromium.launch();
	try {
		for (const width of [1440, 375]) {
			for (const count of [1, 200]) {
				const page = await browser.newPage({
					viewport: { width, height: 900 },
					hasTouch: width === 375,
				});
				let failed = false;
				await serveHistory(page, count, () => failed);
				const openList = async () => {
					await page.goto(
						`${server.origin}/workspace/${workspaceId}?pane=chat`,
					);
					if (width === 375)
						await page
							.getByRole("button", { name: "All chats", exact: true })
							.click();
				};
				const list = page.getByRole("navigation", {
					name: "Chats",
					exact: true,
				});
				const oldest = list.getByText(oldestTitle, { exact: true });
				await openList();
				await oldest.waitFor({ state: "attached" });
				assert.equal(
					await list.locator("[data-conversation-id]").count(),
					count,
				);
				if (count === 200) {
					const olderPage = page.waitForResponse((response) => {
						const url = new URL(response.url());
						return (
							url.pathname === socketPath && url.searchParams.has("beforeId")
						);
					});
					await oldest.scrollIntoViewIfNeeded();
					assert.deepEqual(await (await olderPage).json(), {
						conversations: [],
						more: false,
					});
				}
				await list
					.getByRole("searchbox", { name: "Search chats" })
					.fill(oldestTitle);
				assert.equal(await list.locator("[data-conversation-id]").count(), 1);
				await oldest.click();
				await page.waitForURL(
					(url) => url.searchParams.get("conversation") === chatId(1),
				);
				await page.getByText(oldestReply, { exact: true }).waitFor();
				console.log(
					`PASS ${width} px, ${count} chats: list, search, oldest reply.`,
				);

				if (count === 200) {
					failed = true;
					await openList();
					const alert = list
						.getByRole("alert")
						.filter({ hasText: "Chats could not be loaded" });
					await alert
						.getByText("The connection to the workspace chat failed.")
						.waitFor();
					await alert
						.getByRole("button", { name: "Try again", exact: true })
						.click();
					// Keep returning failures up to the click so no automatic reconnect
					// can hide the alert before it is used.
					failed = false;
					await oldest.waitFor({ state: "attached" });
					assert.equal(
						await list.locator("[data-conversation-id]").count(),
						count,
					);
					console.log(
						`PASS ${width} px: failed connection explains what happened and retry restores all chats.`,
					);
				}
				await page.close();
			}
		}
	} finally {
		await browser.close();
	}
} finally {
	await server.stop();
}
