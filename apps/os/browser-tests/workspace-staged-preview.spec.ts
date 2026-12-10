import assert from "node:assert/strict";
import { canonicalizeOutputContent } from "@tedix/api-contract/utils/os-output-content";
import { chromium } from "playwright";
import { startFixtureServer } from "./fixture-server";

const workspace = "/workspace/00000030-0000-4000-8000-000000000001";
const conversationId = "00000031-0000-4000-8000-000000000001";
const file = {
	workspaceId: workspace.split("/").at(-1)!,
	resourceId: "00000002-0000-4000-8000-000000000002",
};
const documentContent = (text: string) =>
	canonicalizeOutputContent({
		kind: "document",
		file,
		blocks: [
			{ type: "paragraph", text },
			{ type: "paragraph", text: "Original second block" },
		],
	});
const sheetContent = (text: string) =>
	canonicalizeOutputContent({
		kind: "sheet",
		columns: ["Name"],
		rows: [[text], ["Original second row"]],
	});
const deckContent = (title: string) =>
	canonicalizeOutputContent({
		kind: "presentation",
		slides: [
			{ title, bullets: [] },
			{ title: "Original second slide", bullets: [] },
		],
	});
const examples = [
	{
		title: "Planning notes",
		before: documentContent("Before"),
		after: documentContent("Draft note"),
		marked: "Draft note",
		unchanged: "Original second block",
	},
	{
		title: "Owners",
		before: sheetContent("Before"),
		after: sheetContent("Draft cell"),
		marked: "Draft cell",
		unchanged: "Original second row",
	},
	{
		title: "Launch deck",
		before: deckContent("Before"),
		after: deckContent("Draft slide"),
		marked: "Draft slide",
		unchanged: "Original second slide",
	},
];

const server = await startFixtureServer("/");
const browser = await chromium.launch({ headless: true });
try {
	for (const width of [1280, 375]) {
		const page = await browser.newPage({ viewport: { width, height: 850 } });
		try {
			const decisions: Array<[string, string]> = [];
			const at = new Date().toISOString();
			const stamp = { conversationId, turnId: "preview-turn", at };
			await page.routeWebSocket(
				(url) => url.pathname === `${workspace}/chat`,
				(socket) => {
					const send = (frame: unknown) => socket.send(JSON.stringify(frame));
					socket.onMessage((raw) => {
						const frame = JSON.parse(String(raw));
						if (frame.type === "subscribe") {
							send({
								type: "hello",
								waiting: [],
								serverTime: at,
								cursor: 5,
								viewerId: "viewer",
								conversations: [
									{
										id: conversationId,
										title: "Draft changes",
										updatedAt: at,
										lastTurnAt: at,
									},
								],
							});
							if (frame.conversationId !== conversationId) return;
							send({
								type: "ledger.page",
								conversationId,
								hasMore: false,
								events: [
									{
										...stamp,
										type: "turn.started",
										seq: 1,
										authorId: "viewer",
										authorKind: "person",
										text: "Stage three edits",
									},
									...examples.map(({ title }, index) => ({
										...stamp,
										type: "approval.requested",
										seq: index + 2,
										approvalId: String(index),
										stepId: `step-${index}`,
										title,
										reason: "staged_for_review",
										requester: { id: "viewer", kind: "person" },
										staged: {
											kind: "output",
											expiresAt: new Date(Date.now() + 60_000).toISOString(),
										},
									})),
									{
										...stamp,
										type: "turn.finished",
										seq: 5,
										status: "done",
										durationMs: 30,
									},
								],
							});
							send({ type: "caught_up", conversationId, cursor: 5 });
						} else if (frame.type === "read_staged") {
							const { title, before, after } =
								examples[Number(frame.approvalId)]!;
							send({
								type: "staged.output",
								approvalId: frame.approvalId,
								requestId: frame.requestId,
								preview: {
									output: {
										id: `output-${frame.approvalId}`,
										kind: after.kind,
										title,
										status: "active",
										revision: 2,
										revisionId: null,
										updatedAt: at,
										content: after,
									},
									baseRevision: 1,
									baseContent: before,
								},
							});
						} else if (frame.type === "decide_approval") {
							decisions.push([frame.approvalId, frame.decision]);
						}
					});
				},
			);
			await page.goto(
				`${server.origin}${workspace}?conversation=${conversationId}&pane=chat`,
			);
			const preview = page.getByRole("region", {
				name: "Staged output preview",
			});
			const cases = width === 1280 ? examples : examples.slice(0, 1);
			for (const { title, marked, unchanged } of cases) {
				await page.getByRole("button", { name: `Preview ${title}` }).click();
				await preview.getByText("Staged, not applied").waitFor();
				await preview
					.locator("[data-staged-change]")
					.filter({ hasText: marked })
					.first()
					.waitFor();
				await preview.getByText(unchanged, { exact: true }).first().waitFor();
				assert.equal(
					await preview
						.locator("[data-staged-change]")
						.filter({ hasText: unchanged })
						.count(),
					0,
				);
				if (width === 1280) {
					await preview.evaluate((pane) => {
						const stage = pane.closest(".canvas-stage");
						return Promise.allSettled(
							(stage?.getAnimations() ?? []).map(
								(animation) => animation.finished,
							),
						);
					});
					const chat = await page.getByTestId("workspace-chat").boundingBox();
					const pane = await preview.boundingBox();
					assert(
						chat && pane && chat.x + chat.width <= pane.x + 1,
						`${title}: chat ${JSON.stringify(chat)} should sit alongside preview ${JSON.stringify(pane)}`,
					);
				}
				if (title === "Planning notes") {
					await preview.getByText("Workspace file", { exact: true }).waitFor();
					assert.equal(await preview.locator("iframe").count(), 0);
				}
				const action =
					title === "Planning notes"
						? "Discard"
						: title === "Owners"
							? "Accept"
							: "Close preview";
				await preview
					.getByRole("button", { name: action, exact: true })
					.click();
				await preview.waitFor({ state: "hidden" });
			}
			assert.deepEqual(
				decisions,
				width === 1280
					? [
							["0", "deny"],
							["1", "approve"],
						]
					: [["0", "deny"]],
			);
		} finally {
			await page.close();
		}
	}
	console.log(
		"Staged output previews keep desktop chat visible, mark edits, and use the existing decision frames.",
	);
} finally {
	await browser.close();
	await server.stop();
}
