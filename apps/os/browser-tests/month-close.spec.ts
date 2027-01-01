import assert from "node:assert/strict";
import { chromium } from "playwright";
import { App } from "../src/runtime-apps/month-close/server.js";
import manifest from "../src/runtime-apps/month-close/manifest.json";
import { startFixtureServer } from "./fixture-server";
import { routeSandboxProxy } from "./sandbox-proxy-router";

type Ref = { outputId: string; revisionId: string };
type File = Ref & {
	title: string;
	kind: "sheet" | "document" | "upload";
	revision: number;
	status: "active";
};

const server = await startFixtureServer("/", { shared: false });
try {
	const browser = await chromium.launch();
	try {
		for (const width of [1280, 375]) {
			const page = await browser.newPage({ viewport: { width, height: 840 } });
			page.setDefaultTimeout(30_000);
			await routeSandboxProxy(page);
			async function rpc<T>(method: string, input: unknown): Promise<T> {
				const response = await page.request.post(
					`${server.origin}/api/rpc/osWorkspaces/${method}`,
					{ data: { json: input } },
				);
				assert(response.ok(), `${method}: ${await response.text()}`);
				return (await response.json()).json;
			}
			const { workspace } = await rpc<{ workspace: { id: string } }>(
				"workspaces/create",
				{ name: `Example finance ${width}`, visibility: "private" },
			);
			const workspaceId = workspace.id;
			const files: File[] = [];
			const originalNote = "November balance matched the bank.";
			const editedNote = "Updated after close.";
			const note = (text: string) => ({
				kind: "document",
				blocks: [{ type: "paragraph", text }],
			});
			for (const { title, content } of [
				{
					title: "November ledger",
					content: { kind: "sheet", columns: ["Total"], rows: [[42]] },
				},
				{ title: "Owner note", content: note(originalNote) },
			]) {
				const { output, revision } = await rpc<{
					output: { id: string };
					revision: { id: string };
				}>("outputs/create", {
					workspaceId,
					title,
					content,
					kind: content.kind,
				});
				files.push({
					outputId: output.id,
					revisionId: revision.id,
					revision: 1,
					title,
					kind: title === "Owner note" ? "document" : "sheet",
					status: "active",
				});
			}
			const filename = "Supplier receipt.txt";
			const receipt = "Supplier receipt for 42 euros";
			const { resourceId, parts } = await rpc<{
				resourceId: string;
				parts: { url: string }[];
			}>("resources/requestFileUpload", {
				workspaceId,
				filename,
				mimeType: "text/plain",
				size: receipt.length,
			});
			const uploaded = await page.request.put(parts[0]!.url, { data: receipt });
			assert(uploaded.ok(), await uploaded.text());
			const { outputId } = await rpc<{ outputId: string }>(
				"resources/confirmFileUpload",
				{
					workspaceId,
					resourceId,
					document: true,
					parts: [await uploaded.json()],
				},
			);
			const { currentRevision } = await rpc<{
				currentRevision: { id: string };
			}>("outputs/get", { outputId });
			files.push({
				outputId,
				revisionId: currentRevision.id,
				revision: 1,
				title: filename,
				kind: "upload",
				status: "active",
			});
			const latestFiles = [...files];
			const stored = new Map<string, unknown>();
			const app = new App(
				{
					storage: {
						kv: {
							put: (key: string, value: unknown) =>
								stored.set(key, structuredClone(value)),
							get: (key: string) => stored.get(key),
							list: ({
								prefix,
								end,
								limit,
							}: {
								prefix: string;
								end?: string;
								limit: number;
							}) =>
								new Map(
									[...stored]
										.filter(
											([key]) => key.startsWith(prefix) && (!end || key < end),
										)
										.sort(([a], [b]) => b.localeCompare(a))
										.slice(0, limit),
								),
						},
					},
				},
				{
					CONFIG: manifest.config,
					CALLER: {
						principal: { kind: "user", id: "example" },
						actorUserId: "example",
						role: "build",
					},
					TEDIX: {
						outputVersions: (
							_slot: string,
							input:
								| { view: "list" }
								| { view: "resolve" | "pin"; files: Ref[] },
						) => ({
							files:
								input.view === "list"
									? latestFiles
									: files.filter((file) =>
											input.files.some(
												(ref) =>
													ref.outputId === file.outputId &&
													ref.revisionId === file.revisionId,
											),
										),
							nextOffset: null,
						}),
					},
				},
			);
			const { gadget } = await rpc<{ gadget: { id: string } }>(
				"gadgets/create",
				{
					workspaceId,
					name: "Month close",
				},
			);
			await rpc("gadgets/revise", {
				workspaceId,
				gadgetId: gadget.id,
				manifest,
				files: {
					"client.js": await Bun.file(
						new URL(
							"../src/runtime-apps/month-close/client.js",
							import.meta.url,
						),
					).text(),
					"server.js": await Bun.file(
						new URL(
							"../src/runtime-apps/month-close/server.js",
							import.meta.url,
						),
					).text(),
				},
			});
			// The OS sample server does not execute Dynamic Workers. Exercise the
			// shipped App methods with a fixture capability and durable-storage stand-in.
			await page.route("**/api/rpc/osAppRuntime/call", async (route) => {
				const { method, args } = route.request().postDataJSON().json;
				const result = await Reflect.apply(Reflect.get(app, method), app, args);
				await route.fulfill({ json: { json: { result } } });
			});
			await page.goto(
				`${server.origin}/workspace/${workspaceId}?workpiece=gadget%3A${gadget.id}&pane=workpiece`,
			);
			const frame = page
				.frameLocator('iframe[title="Month close"]')
				.frameLocator("iframe");
			await frame
				.getByRole("heading", { name: "Month close", exact: true })
				.waitFor();
			await frame.getByLabel("Month", { exact: true }).fill("2026-11");
			await frame
				.getByLabel("Sheet", { exact: true })
				.selectOption(files[0]!.revisionId);
			await frame
				.getByLabel("Owner note", { exact: true })
				.selectOption(files[1]!.revisionId);
			await frame.getByLabel("Supplier receipt.txt · version 1").check();
			await frame
				.getByRole("button", { name: "Close month", exact: true })
				.click();
			await frame.getByText("Closed · read-only").waitFor();
			const result = await rpc<{ revision: { id: string; revision: number } }>(
				"outputs/revise",
				{
					outputId: files[1]!.outputId,
					content: note(editedNote),
					expectedRevision: 1,
				},
			);
			const newNote = {
				...files[1]!,
				revisionId: result.revision.id,
				revision: result.revision.revision,
			};
			files.push(newNote);
			latestFiles[1] = newNote;
			await frame.getByRole("button", { name: "Reload", exact: true }).click();
			for (const [name, expected] of [
				["November ledger · version 1", "42"],
				["Owner note · version 1", originalNote],
				["Supplier receipt.txt · version 1", receipt],
			]) {
				const popupOpened = page.waitForEvent("popup");
				await frame.getByRole("button", { name, exact: true }).click();
				const popup = await popupOpened;
				await popup.getByText(expected, { exact: true }).waitFor();
				if (name.startsWith("Owner"))
					assert.equal(
						await popup.getByText(editedNote, { exact: true }).count(),
						0,
					);
				await popup.close();
			}
			assert(
				await frame
					.locator("main")
					.evaluate((main) => main.scrollWidth <= main.clientWidth),
			);
			if (process.env.MONTH_CLOSE_PROOF_DIR)
				await page.screenshot({
					path: `${process.env.MONTH_CLOSE_PROOF_DIR}/month-close-${width}.png`,
				});
			await frame.getByRole("button", { name: "Correct record" }).click();
			await frame
				.getByLabel("Owner note", { exact: true })
				.selectOption(newNote.revisionId);
			await frame
				.getByLabel("Reason")
				.fill("Include the corrected owner note.");
			await frame.getByRole("button", { name: "Save correction" }).click();
			await frame
				.getByRole("button", { name: "Owner note · version 2", exact: true })
				.waitFor();
			await frame.getByText(/^Closed · .* · 2026-11 close$/).click();
			await frame
				.getByRole("button", { name: "Owner note · version 1", exact: true })
				.waitFor();
			await frame.getByRole("button", { name: "Reopen month" }).click();
			await frame.getByLabel("Reason").fill("Review a late receipt.");
			await frame.getByRole("button", { name: "Reopen month" }).last().click();
			await frame.getByText("Reopened", { exact: true }).waitFor();
			await frame.getByText(/^Reopened · /).click();
			await frame.getByText("Review a late receipt.").waitFor();
			await page.close();
			console.log(
				`PASS ${width}px: pinned versions survive editing, with correction and reopen history`,
			);
		}
	} finally {
		await browser.close();
	}
} finally {
	await server.stop();
}
