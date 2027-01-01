import assert from "node:assert/strict";
import type { OsOutputRevision } from "@tedix/api-contract/schemas/os-output-content";
import type { WorkItem } from "@tedix/api-contract/schemas/work-item-record";
import { chromium } from "playwright";
import { buildCallFollowUpsStarter } from "../scripts/build-call-follow-ups-starter";
import { startFixtureServer } from "./fixture-server";
import { routeSandboxProxy } from "./sandbox-proxy-router";

const {
	gadgets: [starter],
} = await buildCallFollowUpsStarter();
assert(starter?.files);
const server = await startFixtureServer("/", { shared: false });

try {
	const browser = await chromium.launch();
	try {
		for (const width of [1440, 375]) {
			const page = await browser.newPage({
				viewport: { width, height: 900 },
				isMobile: width === 375,
				hasTouch: width === 375,
			});
			try {
				await routeSandboxProxy(page);
				async function rpc<T>(method: string, json: object): Promise<T> {
					const response = await page.request.post(
						`${server.origin}/api/rpc/${method}`,
						{ data: { json } },
					);
					assert(response.ok(), `${method}: ${await response.text()}`);
					return (await response.json()).json;
				}
				const {
					workspace: { id: workspaceId },
				} = await rpc<{
					workspace: { id: string };
				}>("osWorkspaces/workspaces/create", {
					name: `Fictional call review ${width}`,
					visibility: "private",
				});
				const doc = (...paragraphs: string[]) => ({
					kind: "document",
					blocks: paragraphs.map((text) => ({ type: "paragraph", text })),
				});
				async function createDoc(
					slot: string,
					title: string,
					...paragraphs: string[]
				) {
					const { revision } = await rpc<{ revision: OsOutputRevision }>(
						"osWorkspaces/outputs/create",
						{
							workspaceId,
							title,
							kind: "document",
							content: doc(...paragraphs),
						},
					);
					await rpc("osWorkspaces/resources/create", {
						workspaceId,
						slot,
						selection: {
							providerId: "tedix",
							resourceType: "output",
							providerResourceId: revision.outputId,
							connectionScope: "tenant",
							name: title,
							metadata: {},
						},
					});
					return revision;
				}
				async function latest(outputId: string) {
					const { currentRevision } = await rpc<{
						currentRevision: OsOutputRevision;
					}>("osWorkspaces/outputs/get", { outputId });
					return currentRevision;
				}
				const note = await createDoc(
					"call_note",
					"Original call note",
					"Raw notes: Myra, proofs due Friday.",
				);
				const noteV2 = await rpc<{ revision: OsOutputRevision }>(
					"osWorkspaces/outputs/revise",
					{
						outputId: note.outputId,
						expectedRevision: note.revision,
						content: doc(
							"Raw notes: Myra, proofs due Friday.",
							"Question for Alex: Which format?",
						),
					},
				);
				const summary = await createDoc(
					"call_summaries",
					"Saved call summaries",
					"Birch: Myra will deliver the proofs.",
					"Cedar: Myra will review the invoice.",
					"Unrelated: Myrabel confirmed receipt.",
				);
				const title = "Check proofs with Myra";
				const description = `Ask Myra about proofs. [Original note](/outputs/${note.outputId})`;
				const task = await rpc<WorkItem>("workItems/create", {
					workspaceId,
					sourceDocumentId: note.outputId,
					title,
					description,
					dueDate: "2099-03-31",
					accountableOwnerType: "user",
					accountableOwnerId: "demo-alex",
				});
				const unrelated = await rpc<WorkItem>("workItems/create", {
					workspaceId,
					title: "Unlinked: call Myra",
				});
				async function readTask(id: string) {
					return (
						await rpc<{ workItem: WorkItem }>("workItems/getById", { id })
					).workItem;
				}
				const { gadget } = await rpc<{ gadget: { id: string } }>(
					"osWorkspaces/gadgets/create",
					{ workspaceId, name: starter.name },
				);
				await rpc("osWorkspaces/gadgets/revise", {
					workspaceId,
					gadgetId: gadget.id,
					manifest: starter.manifest,
					files: starter.files,
				});
				const writes: string[] = [];
				page.on("request", (request) => {
					const path = new URL(request.url()).pathname;
					if (
						/\/workInteractions\/(?:create|respond|cancel|routeOwnership|recordDraftDelivery)$/.test(
							path,
						) ||
						/\/(?:messaging|outbound)\/[^/]*send/i.test(path) ||
						/\/(?:outputs\/revise|workItems\/updateSpecification)$/.test(path)
					)
						writes.push(path);
				});
				await page.goto(
					`${server.origin}/workspace/${workspaceId}?workpiece=gadget:${gadget.id}&pane=workpiece`,
				);
				const app = page
					.frameLocator(`iframe[title="${starter.name}"]`)
					.frameLocator("iframe");
				await app
					.getByRole("textbox", { name: "Name as written" })
					.fill("Myra");
				await app.getByRole("textbox", { name: "Correct name" }).fill("Maya");
				const preview = app.getByRole("button", { name: "Preview correction" });
				const confirm = app.getByRole("button", {
					name: "Confirm selected changes",
				});
				await preview.click();
				await app
					.getByText("Birch: Maya will deliver the proofs.", { exact: true })
					.waitFor();
				await app
					.getByText("Cedar: Maya will review the invoice.", { exact: true })
					.waitFor();
				await app
					.getByText("Check proofs with Maya", { exact: true })
					.waitFor();
				assert.equal(
					await app.getByText(unrelated.title, { exact: true }).count(),
					0,
				);
				assert.equal(await app.getByRole("article").count(), 2);
				assert.deepEqual(writes, []);
				assert.equal((await latest(summary.outputId)).id, summary.id);
				assert.equal((await readTask(task.id)).title, title);
				assert(
					await app
						.locator("main")
						.evaluate(
							() => document.documentElement.scrollWidth <= window.innerWidth,
						),
				);

				// The saved summary may succeed even if a separate task changed.
				const concurrentDescription = `${description}\nAlex added a detail.`;
				if (width === 1440)
					await rpc("workItems/updateSpecification", {
						id: task.id,
						description: concurrentDescription,
						expectedWorkItemVersion: task.version,
					});
				await confirm.click();
				if (width === 1440) {
					await app
						.getByText("Changed since preview", { exact: true })
						.waitFor();
					assert.equal(
						(await readTask(task.id)).description,
						concurrentDescription,
					);
					await preview.click();
					await app
						.getByText("Check proofs with Maya", { exact: true })
						.waitFor();
					await confirm.click();
				}
				await app
					.getByText("Saved. Nothing was sent.", { exact: true })
					.waitFor();
				assert.deepEqual(writes.sort(), [
					"/api/rpc/osWorkspaces/outputs/revise",
					"/api/rpc/workItems/updateSpecification",
				]);
				const savedSummary = await latest(summary.outputId);
				assert.equal(savedSummary.revision, summary.revision + 1);
				assert(savedSummary.content.kind === "document");
				assert.deepEqual(
					savedSummary.content.blocks.map((block) =>
						"text" in block ? block.text : null,
					),
					[
						"Birch: Maya will deliver the proofs.",
						"Cedar: Maya will review the invoice.",
						"Unrelated: Myrabel confirmed receipt.",
					],
				);
				const updated = await readTask(task.id);
				assert.equal(updated.title, "Check proofs with Maya");
				assert.equal(
					updated.description,
					(width === 1440 ? concurrentDescription : description).replace(
						"Myra",
						"Maya",
					),
				);
				assert.equal(updated.accountableOwnerId, task.accountableOwnerId);
				assert.equal(updated.dueDate, task.dueDate);
				assert.equal((await readTask(unrelated.id)).title, unrelated.title);
				assert.deepEqual(await latest(note.outputId), noteV2.revision);
				const { revisions } = await rpc<{ revisions: OsOutputRevision[] }>(
					"osWorkspaces/outputs/history",
					{ outputId: note.outputId, revision: note.revision },
				);
				assert.deepEqual(revisions[0]?.content, note.content);
				await preview.click();
				await app
					.getByText("No matching text in saved summaries or linked tasks.", {
						exact: true,
					})
					.waitFor();
				console.log(
					`PASS ${width}px — preview, confirm, saved summaries and linked task, unchanged original and history, zero sends`,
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
