import assert from "node:assert/strict";
import type { Page } from "playwright";
import { ORG_ID } from "../dev/local-fixtures/core";
import { startEditorTabs } from "./doc-editor-tabs";

const rows = ["Pack labels", "Check lids", "Count boxes", "Count boxes"];
const item = (title: string) => ({
	type: "taskItem",
	attrs: { checked: false },
	content: [{ type: "paragraph", content: [{ type: "text", text: title }] }],
});
const tasks = [
	{ id: "9000a001-0000-4000-8000-000000000001", title: rows[0], owner: "Maya" },
	{ id: "9000a001-0000-4000-8000-000000000002", title: rows[1], owner: "Alex" },
	{ id: "9000a001-0000-4000-8000-000000000003", title: rows[2], owner: "Maya" },
] as const;

for (const width of [1440, 375]) {
	const tabs = await startEditorTabs({
		kind: "document",
		phone: width === 375 ? { width, height: 800 } : undefined,
		content: {
			kind: "document",
			blocks: [],
			richText: {
				type: "doc",
				content: [{ type: "taskList", content: rows.map(item) }],
			},
		},
	});
	try {
		let disposition = "proposed";
		let completions = 0;
		const taskRows = () =>
			tasks.map(({ id, title, owner }, index) => ({
				id,
				orgId: ORG_ID,
				title,
				disposition: index === 0 ? disposition : "proposed",
				version: 1,
				accountableOwnerType: "user",
				accountableOwnerId: owner,
				metadata: {},
			}));
		async function wireWork(page: Page, actor: "Maya" | "Alex" | "Viewer") {
			await page.setViewportSize({ width, height: 800 });
			await page.route("**/api/rpc/userProfile/getMine", async (route) => {
				const response = await route.fetch();
				const { json } = await response.json();
				await route.fulfill({
					response,
					json: { json: { ...json, id: actor } },
				});
			});
			if (actor === "Viewer") {
				await page.route(
					/\/api\/rpc\/(osCollaborators\/open|osWorkspaces\/workspaces\/openItem)$/,
					async (route) => {
						const response = await route.fetch();
						const payload = await response.json();
						const opened = route.request().url().endsWith("/openItem")
							? payload.json.opened
							: payload.json;
						if (opened?.capability) {
							opened.role = "use";
							opened.isOwner = false;
							opened.capability.role = "use";
						}
						await route.fulfill({ response, json: payload });
					},
				);
			}
			await page.route("**/api/rpc/workItems/list", async (route) => {
				const input = route.request().postDataJSON()?.json;
				if (input?.sourceDocumentId !== tabs.outputId) return route.continue();
				await route.fulfill({
					json: {
						json: {
							data: taskRows(),
							pagination: { hasMore: false },
						},
					},
				});
			});
			await page.route("**/api/rpc/workItems/getById", async (route) => {
				const workItem = taskRows().find(
					(task) => task.id === route.request().postDataJSON()?.json?.id,
				);
				if (!workItem) return route.continue();
				await route.fulfill({
					json: {
						json: {
							workItem,
							comments: [],
							canComplete:
								workItem.disposition === "accepted" &&
								actor === workItem.accountableOwnerId,
							canHandIn: false,
						},
					},
				});
			});
			await page.route("**/api/rpc/workItems/complete", async (route) => {
				assert.equal(actor, "Maya");
				assert.equal(disposition, "accepted");
				assert.deepEqual(
					route.request().postDataJSON()?.json?.plainCompletion,
					{
						workItemId: tasks[0].id,
						orgId: ORG_ID,
						accountId: actor,
						expectedVersion: 1,
					},
				);
				completions++;
				disposition = "completed";
				await route.fulfill({ json: { json: taskRows()[0] } });
			});
		}
		const open = (actor: "Maya" | "Alex" | "Viewer") =>
			tabs.open((page) => wireWork(page, actor));
		const maya = await open("Maya");
		const status = (view: typeof maya, title: string, state: string) =>
			view.editor.getByRole("button", { name: `${title} · Task: ${state}` });
		const box = (view: typeof maya, index: number) =>
			view.editor.locator('input[type="checkbox"]').nth(index);
		const row = (view: typeof maya, title: string) =>
			view.editor.locator("li[data-checked]").filter({ hasText: title });
		for (const [index, actor] of (["Maya", "Alex"] as const).entries()) {
			const view = index === 0 ? maya : await open(actor);
			await status(view, rows[index]!, "Proposed").waitFor();
			const saved = tabs.waitForSave(view.page, (content) =>
				JSON.stringify(content).includes('"checked":true'),
			);
			await box(view, index).check();
			await saved;
			await status(view, rows[index]!, "Proposed").waitFor();
			assert.equal(completions, 0);
		}
		assert.equal(
			await row(maya, "Count boxes").locator(".doc-task-progress").count(),
			0,
		);
		const saved = await tabs.saved();
		assert.deepEqual(
			saved.content.richText.content[0].content.map(
				(node: { attrs: { checked: boolean } }) => node.attrs.checked,
			),
			[true, true, false, false],
		);
		assert(!JSON.stringify(saved.content).includes("Task:"));
		assert(
			await maya.editor.evaluate(
				(element) => element.scrollWidth <= element.clientWidth,
			),
		);
		if (process.env.TEDIX_ROW_TASK_PROOF_DIR)
			await maya.page.screenshot({
				path: `${process.env.TEDIX_ROW_TASK_PROOF_DIR}/checklist-${width}.png`,
			});

		// Acceptance is a separate Work transition. Compare permission flags
		// for the same accepted task, then confirm its explicit completion.
		disposition = "accepted";
		for (const actor of ["Alex", "Viewer", "Maya"] as const) {
			const view = await open(actor);
			await status(view, "Pack labels", "Accepted").click();
			const dialog = view.page.getByRole("dialog", { name: "Pack labels" });
			const link = dialog.getByRole("link", { name: "Open in Work" });
			await link.waitFor();
			assert.equal(
				await link.getAttribute("href"),
				`/work/items/${tasks[0].id}`,
			);
			const finish = dialog.getByRole("button", { name: "Mark complete" });
			if (actor !== "Maya") {
				assert.equal(await finish.count(), 0);
				if (actor === "Viewer") {
					await view.page.keyboard.press("Escape");
					assert.equal(
						await view.editor.getAttribute("contenteditable"),
						"false",
					);
					assert(await box(view, 0).isChecked());
					await box(view, 0).click();
					assert(await box(view, 0).isChecked());
				}
				continue;
			}
			await finish.click();
			assert.equal(completions, 0);
			await view.page
				.getByRole("alertdialog")
				.getByRole("button", { name: "Mark complete" })
				.click();
			await dialog.getByText("Completed", { exact: true }).waitFor();
			await view.page.keyboard.press("Escape");
			await status(view, "Pack labels", "Completed").waitFor();
			assert(await box(view, 0).isChecked());
			await status(view, "Check lids", "Proposed").waitFor();
		}
		assert.equal(completions, 1);
		console.log(
			`PASS ${width}px: Maya and Alex save checkboxes independently of Work. Another teammate and a read-only viewer can open Work. Only the authorized action completes the task.`,
		);
	} finally {
		await tabs.stop();
	}
}
