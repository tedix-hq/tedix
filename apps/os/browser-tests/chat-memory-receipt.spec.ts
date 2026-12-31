import assert from "node:assert/strict";
import { chromium } from "playwright";
import { WORKSPACE_REVENUE } from "../dev/local-fixtures/core";
import type { WorkspaceChatLedgerEvent } from "../src/lib/workspace-chat-protocol";
import { startFixtureServer } from "./fixture-server";

const server = await startFixtureServer();
const browser = await chromium.launch();
try {
	const at = "2026-12-29T12:00:00.000Z";
	const conversationId = "memory-check";
	const authorId = "fixture-owner";
	const sourceId = "saved-turn";
	const revisionId = "12000000-0000-4000-a000-000000000001";
	const command = `Show workspace memory ${revisionId} from ${sourceId}`;
	const reply = "The saved entry says to use bullet lists in release notes.";
	for (const width of [1280, 375]) {
		const page = await browser.newPage({ viewport: { width, height: 850 } });
		const ledger: WorkspaceChatLedgerEvent[] = [];
		const turn = (
			turnId: string,
			text: string,
			answer: string,
			memoryReceipt?: Extract<
				WorkspaceChatLedgerEvent,
				{ type: "assistant.done" }
			>["memoryReceipt"],
		) => {
			const stamp = { at, conversationId, turnId };
			const seq = ledger.length;
			const events: WorkspaceChatLedgerEvent[] = [
				{
					...stamp,
					seq: seq + 1,
					type: "turn.started",
					authorId,
					authorKind: "person",
					text,
				},
				{
					...stamp,
					seq: seq + 2,
					type: "assistant.done",
					messageId: turnId,
					text: answer,
					memoryReceipt,
				},
				{
					...stamp,
					seq: seq + 3,
					type: "turn.finished",
					status: "done",
					durationMs: 10,
				},
			];
			ledger.push(...events);
			return events;
		};
		turn("question", "What format do we use?", "Use bullet lists.");
		turn(
			"ack",
			"Actually, use bullet lists.",
			"Got it — I’ll use bullet lists.",
		);
		turn(
			sourceId,
			"Correct the release notes preference.",
			"I updated the preference.",
			{
				status: "saved",
				sourceId,
				revisionId,
			},
		);
		turn(
			"refusal",
			"Save this as memory.",
			"This workspace’s policy refused the change.",
			{ status: "no_change" },
		);
		await page.routeWebSocket(/\/workspace\/[^/]+\/chat(?:\?|$)/, (socket) => {
			const send = (message: unknown) => socket.send(JSON.stringify(message));
			socket.onMessage((data) => {
				const request = JSON.parse(String(data));
				if (request.type === "ping") send({ type: "pong" });
				if (request.type === "subscribe") {
					send({
						type: "hello",
						cursor: ledger.length,
						serverTime: at,
						conversations: [
							{
								id: conversationId,
								title: "Memory check",
								updatedAt: at,
								lastTurnAt: at,
							},
						],
						waiting: [],
						viewerId: authorId,
					});
					if (request.conversationId === conversationId)
						for (const event of ledger)
							if (event.seq > (request.cursor ?? 0)) send(event);
					send({ type: "caught_up", conversationId: request.conversationId });
				}
				if (request.type === "send_turn") {
					assert.equal(request.text, command);
					for (const event of turn(request.clientTurnId, command, reply, {
						status: "no_change",
					}))
						send(event);
				}
			});
		});
		await page.goto(
			`${server.origin}/chat?conversation=ws:${WORKSPACE_REVENUE}:${conversationId}`,
		);
		const row = (id: string) => page.locator(`[data-chat-turn-id="${id}"]`);
		const chatSaved = "Message and reply saved in this chat.";
		for (const id of ["question", "ack"]) {
			await row(id).getByText(chatSaved, { exact: true }).waitFor();
			assert.equal(
				await row(id)
					.getByText(/workspace memory/i)
					.count(),
				0,
			);
		}
		await row("refusal").getByText("No workspace memory change.").waitFor();
		const saved = row(sourceId);
		await saved.getByText(chatSaved, { exact: true }).waitFor();
		await saved
			.getByText("Saved to workspace memory.", { exact: true })
			.waitFor();
		await saved.getByRole("button", { name: "How to undo" }).click();
		await saved
			.getByText(`Undo workspace memory ${revisionId} from ${sourceId}`)
			.waitFor();
		assert.equal(
			await saved.evaluate(
				(element) => element.scrollWidth <= element.clientWidth,
			),
			true,
		);
		await saved.getByRole("button", { name: "Open memory entry" }).click();
		await page.getByText(reply).waitFor();
		await page.reload();
		await saved
			.getByText("Saved to workspace memory.", { exact: true })
			.waitFor();
		await page.close();
		console.log(
			`PASS: ${width}px workspace chat memory receipt, exact entry, undo guidance and reload`,
		);
	}
} finally {
	await browser.close();
	await server.stop();
}
