import assert from "node:assert/strict";
import { chromium } from "playwright";
import { WORKSPACE_REVENUE } from "../dev/local-fixtures/core";
import type { WorkspaceChatLedgerEvent } from "../src/lib/workspace-chat-protocol";
import { startFixtureServer } from "./fixture-server";

const server = await startFixtureServer("/", { shared: false });
try {
	const browser = await chromium.launch();
	try {
		const workspaceId = WORKSPACE_REVENUE;
		const title = "packing-list.jpg";
		const conversationId = "photo-checklist";
		const corrected = ["Pack labels", "Check lids", "Count boxes"];
		const initial = ["Pack cables", "Check lights", "Count boxes"];
		for (const width of [1440, 375]) {
			const page = await browser.newPage({
				viewport: { width, height: 800 },
				isMobile: width === 375,
				hasTouch: width === 375,
			});
			try {
				const rpc = async (method: string, input: object) => {
					const response = await page.request.post(
						`${server.origin}/api/rpc/osWorkspaces/${method}`,
						{ data: { json: input } },
					);
					assert(response.ok(), await response.text());
					return (await response.json()).json;
				};
				await page.setContent(
					`<div id="packing-list" style="width:260px;background:#faf0d8;padding:24px;font:20px serif">Packing list<ul>${corrected.map((text) => `<li>${text}</li>`).join("")}</ul></div>`,
				);
				const bytes = await page
					.locator("#packing-list")
					.screenshot({ type: "jpeg" });
				const { resourceId, parts } = await rpc("resources/requestFileUpload", {
					workspaceId,
					filename: title,
					mimeType: "image/jpeg",
					size: bytes.length,
				});
				const uploaded = await page.request.put(parts[0].url, { data: bytes });
				assert(uploaded.ok(), await uploaded.text());
				await rpc("resources/confirmFileUpload", {
					workspaceId,
					resourceId,
					parts: [await uploaded.json()],
				});

				const stamp = {
					at: "2026-12-29T12:00:00Z",
					turnId: "packing",
					conversationId,
				};
				const ledger: WorkspaceChatLedgerEvent[] = [
					{
						...stamp,
						seq: 1,
						type: "turn.started",
						text: "Turn this photo into a checklist.",
						attachments: [
							{
								outputId: resourceId,
								title,
								revision: 1,
								revisionId: resourceId,
							},
						],
					},
					{
						...stamp,
						seq: 2,
						type: "assistant.done",
						messageId: "checklist",
						text: initial
							.map((text, index) => `- [${index === 2 ? "x" : " "}] ${text}`)
							.join("\n"),
					},
					{
						...stamp,
						seq: 3,
						type: "turn.finished",
						status: "done",
						durationMs: 10,
					},
				];
				await page.routeWebSocket(
					/\/workspace\/[^/]+\/chat(?:\?|$)/,
					(socket) => {
						const send = (data: unknown) => socket.send(JSON.stringify(data));
						socket.onMessage((raw) => {
							const request = JSON.parse(String(raw));
							if (request.type === "ping") send({ type: "pong" });
							if (request.type !== "subscribe") return;
							send({
								type: "hello",
								cursor: ledger.length,
								serverTime: stamp.at,
								conversations: [
									{
										id: conversationId,
										title: "Packing list",
										updatedAt: stamp.at,
										lastTurnAt: stamp.at,
									},
								],
								waiting: [],
							});
							if (request.conversationId === conversationId)
								for (const event of ledger)
									if (event.seq > (request.cursor ?? 0)) send(event);
							send({
								type: "caught_up",
								conversationId: request.conversationId,
							});
						});
					},
				);
				await page.goto(
					`${server.origin}/chat?conversation=ws:${workspaceId}:${conversationId}`,
				);
				const action = page.getByRole("button", { name: "Review checklist" });
				if (width === 375) await action.tap();
				else await action.click();
				const dialog = page.getByRole("dialog", { name: "Review checklist" });
				const photo = dialog.getByRole("img", { name: title });
				await photo.waitFor();
				assert(
					await photo.evaluate((img) =>
						(img as HTMLImageElement).decode().then(() => true),
					),
				);
				const rows = dialog.getByRole("textbox");
				assert.deepEqual(
					await rows.evaluateAll((inputs) =>
						inputs.map((input) => (input as HTMLInputElement).value),
					),
					initial,
				);
				const photoBox = (await photo.boundingBox())!;
				const rowBox = (await rows.first().boundingBox())!;
				if (width === 1440) assert(photoBox.x + photoBox.width <= rowBox.x);
				else assert(photoBox.y + photoBox.height <= rowBox.y);
				await rows.nth(0).fill(corrected[0]!);
				await rows.nth(1).fill(corrected[1]!);
				const saved = page.waitForResponse((response) =>
					response.url().endsWith("/osWorkspaces/outputs/create"),
				);
				await dialog.getByRole("button", { name: "Save as Doc" }).click();
				const response = await saved;
				assert(response.ok(), await response.text());
				const { output } = (await response.json()).json;
				const { currentRevision } = await rpc("outputs/get", {
					outputId: output.id,
				});
				assert.deepEqual(currentRevision.content.blocks, [
					{
						type: "checklist",
						items: corrected.map((text, index) => ({
							text,
							checked: index === 2,
						})),
					},
					{ type: "workspaceFile", workspaceId, resourceId },
				]);
				await page.waitForURL((url) => url.href.includes(output.id));
				await page.reload();
				const doc = page.frameLocator("iframe").first().frameLocator("iframe");
				const checklist = doc.locator('[data-type="taskList"]');
				await checklist.getByText(corrected[1]!, { exact: true }).waitFor();
				assert.deepEqual(
					await checklist.locator("li p").allTextContents(),
					corrected,
				);
				const embed = doc.locator(
					`[data-doc-workspace-file][data-resource-id="${resourceId}"]`,
				);
				await embed.waitFor();
				console.log(
					`Photo checklist corrected, saved and reopened with the original resource at ${width}px`,
				);
			} finally {
				await page.close();
			}
		}
	} finally {
		await browser.close();
	}
} finally {
	await server.stop();
}
