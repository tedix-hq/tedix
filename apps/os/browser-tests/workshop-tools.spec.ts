import assert from "node:assert/strict";
import { Database } from "bun:sqlite";
import { chromium, type Page } from "playwright";
import { buildWorkshopToolsStarter } from "../scripts/build-workshop-tools-starter";
import { App } from "../src/runtime-apps/workshop-tools/server.js";
import { startFixtureServer } from "./fixture-server";
import { routeSandboxProxy } from "./sandbox-proxy-router";

const {
	gadgets: [starter],
} = await buildWorkshopToolsStarter();
assert(starter?.files);
const [maya, alex] = [
	{ id: "dev-operator", name: "Maya Lindqvist" },
	{ id: "demo-alex", name: "Alex" },
] as const;
const manifest = {
	...starter.manifest,
	config: {
		...starter.manifest.config,
		settings: { ...starter.manifest.config?.settings, roster: [maya, alex] },
	},
};
const server = await startFixtureServer("/", { shared: false });

async function rpc<T>(page: Page, method: string, json: object): Promise<T> {
	const response = await page.request.post(
		`${server.origin}/api/rpc/${method}`,
		{ data: { json } },
	);
	assert(response.ok(), `${method}: ${await response.text()}`);
	return (await response.json()).json;
}

try {
	const browser = await chromium.launch();
	try {
		for (const width of [1440, 375]) {
			using db = new Database(":memory:");
			const storage = {
				sql: {
					exec(sql: string, ...params: (string | number)[]) {
						const rows = db.query(sql).all(...params);
						return { toArray: () => rows };
					},
				},
				transactionSync: <T>(run: () => T) => db.transaction(run)(),
			};
			const options = {
				viewport: { width, height: 900 },
				hasTouch: width === 375,
				colorScheme: width === 375 ? ("dark" as const) : ("light" as const),
			};
			const setup = await browser.newPage(options);
			const { workspace } = await rpc<{ workspace: { id: string } }>(
				setup,
				"osWorkspaces/workspaces/create",
				{ name: "Sample workshop", visibility: "org" },
			);
			const workspaceId = workspace.id;
			const { gadget } = await rpc<{ gadget: { id: string } }>(
				setup,
				"osWorkspaces/gadgets/create",
				{ workspaceId, name: starter.name },
			);
			await rpc(setup, "osWorkspaces/gadgets/revise", {
				workspaceId,
				gadgetId: gadget.id,
				expectedRevision: 0,
				manifest,
				files: starter.files,
			});
			const url = `${server.origin}/workspace/${workspaceId}?pane=workpiece&workpiece=gadget%3A${gadget.id}`;
			const app = (page: Page, userId: string, kind = "user") =>
				new App(
					{ storage },
					{
						CONFIG: manifest.config,
						CALLER: {
							role: "use",
							preview: false,
							actorUserId: userId,
							principal: { kind, id: userId },
						},
						TEDIX: {
							async outputVersions(
								slot: string,
								{
									view,
									files,
								}: {
									view: string;
									files: { outputId: string; revisionId: string }[];
								},
							) {
								assert.equal(slot, "workspace_files");
								assert.equal(view, "resolve");
								const matches = await Promise.all(
									files.map(async (ref) => {
										const { output, currentRevision } = await rpc<{
											output: { workspaceId: string; title: string };
											currentRevision: {
												id: string;
												revision: number;
												content: { file?: unknown };
											};
										}>(page, "osWorkspaces/outputs/get", {
											outputId: ref.outputId,
										});
										assert.equal(output.workspaceId, workspaceId);
										if (
											currentRevision.id !== ref.revisionId ||
											!currentRevision.content.file
										)
											return null;
										return {
											...ref,
											title: output.title,
											revision: currentRevision.revision,
											kind: "upload",
											status: "active",
										};
									}),
								);
								return { files: matches.filter(Boolean) };
							},
						},
					},
				);
			async function connect(page: Page, userId: string) {
				await routeSandboxProxy(page);
				await page.route("**/api/rpc/osAppRuntime/client", async (route) => {
					const { json } = await (await route.fetch()).json();
					await route.fulfill({
						json: { json: { ...json, capabilities: manifest.capabilities } },
					});
				});
				await page.route("**/api/rpc/osAppRuntime/call", async (route) => {
					const { method, args, gadgetId, session } = route
						.request()
						.postDataJSON().json;
					assert.equal(gadgetId, gadget.id);
					assert(String(session).startsWith(`fixture-only:${gadget.id}:`));
					assert(
						manifest.operations?.some((operation) => operation.name === method),
					);
					const actor = app(page, userId);
					const result = await Reflect.apply(
						Reflect.get(actor, method),
						actor,
						args,
					);
					await route.fulfill({ json: { json: { result } } });
				});
				await page.goto(url);
				return page
					.frameLocator('iframe[title="Workshop tools"]')
					.frameLocator("iframe");
			}

			const screen = await connect(setup, maya.id);
			await screen.getByText("No tools registered yet.").waitFor();
			const registration = screen.getByRole("region", {
				name: "Register a tool",
			});
			for (const [name, location, day] of [
				["Cordless drill", "Bench 2", "2026-12-09"],
				["Orbital sander", "Cabinet A", "2027-01-13"],
			]) {
				await registration.getByLabel("Tool name").fill(name!);
				await registration.getByLabel("Location").fill(location!);
				await registration
					.getByLabel("Responsible teammate")
					.selectOption(maya.id);
				await registration.getByLabel("Last check").fill(day!);
				await registration.getByLabel("Check every (days)").fill("30");
				await registration
					.getByRole("button", { name: "Register tool" })
					.click();
				await screen.getByRole("heading", { name, exact: true }).waitFor();
				await screen
					.getByRole("status")
					.getByText("Saved.", { exact: true })
					.waitFor();
			}
			const list = screen.getByRole("region", { name: "Tool list" });
			const tool = screen.getByRole("article");
			for (const [name, borrower] of [
				["Cordless drill", "Robin"],
				["Orbital sander", "Sam"],
			]) {
				await list.getByRole("button", { name }).click();
				await tool.getByRole("heading", { name, exact: true }).waitFor();
				await tool.getByRole("button", { name: "Lend tool" }).click();
				await tool.getByLabel("Borrower", { exact: true }).fill(borrower!);
				await tool.getByRole("button", { name: "Save change" }).click();
				await tool.getByText("On loan", { exact: true }).waitFor();
				await screen
					.getByRole("status")
					.getByText("Saved.", { exact: true })
					.waitFor();
			}
			await list.getByRole("button", { name: "Cordless drill" }).click();
			await tool
				.getByRole("heading", { name: "Cordless drill", exact: true })
				.waitFor();
			const id = await tool.locator("code").innerText();
			await tool.getByRole("button", { name: "Return damaged" }).click();
			const note = "Fictional damage: cracked housing near the trigger.";
			await tool.getByLabel("Damage note").fill(note);
			const bytes = await setup.evaluate(() => {
				const canvas = document.createElement("canvas");
				canvas.width = 280;
				canvas.height = 80;
				const ctx = canvas.getContext("2d")!;
				ctx.fillStyle = "#fff";
				ctx.fillRect(0, 0, 280, 80);
				ctx.fillStyle = "#000";
				ctx.fillText("Sample drill — cracked housing", 20, 42);
				return canvas.toDataURL().split(",")[1]!;
			});
			await tool.getByLabel("Damage photo").setInputFiles({
				name: "sample-damaged-drill.png",
				mimeType: "image/png",
				buffer: Buffer.from(bytes, "base64"),
			});
			await tool.getByRole("button", { name: "Save change" }).click();
			await tool.getByText("Damaged", { exact: true }).waitFor();
			await screen
				.getByRole("status")
				.getByText("Saved.", { exact: true })
				.waitFor();
			assert.equal(
				await tool.getByRole("button", { name: "Lend tool" }).count(),
				0,
			);
			const serverApp = app(setup, maya.id);
			assert.deepEqual(
				await serverApp.update({
					id,
					version: 3,
					action: "lend",
					borrower: "Sam",
				}),
				{ error: "unavailable" },
			);
			assert.deepEqual(
				await serverApp.update({
					id,
					version: 3,
					action: "handoff",
					ownerId: "not-a-workspace-member",
				}),
				{ error: "invalidOwner" },
			);
			assert.deepEqual(app(setup, maya.id, "share_session").history({ id }), {
				error: "denied",
			});
			assert.deepEqual(
				await serverApp.update({
					id,
					version: 2,
					action: "handoff",
					ownerId: alex.id,
				}),
				{ error: "changed" },
			);

			const due = screen.getByRole("region", { name: "Checks due" });
			await due.getByLabel("Check month").fill("2027-01");
			await due.getByRole("button", { name: "Show checks" }).click();
			await due.getByText("2027-01-08", { exact: true }).waitFor();
			assert.equal(
				await due.getByRole("button", { name: "Orbital sander" }).count(),
				0,
			);
			await tool
				.getByRole("button", { name: "Hand off responsibility" })
				.click();
			await tool.getByLabel("Responsible teammate").selectOption(alex.id);
			await tool.getByRole("button", { name: "Save change" }).click();
			await tool
				.getByText("Responsibility handed off", { exact: true })
				.waitFor();

			// The recipient opens a fresh browser context in the following year.
			const later = await browser.newPage({
				...options,
				extraHTTPHeaders: { "x-tedix-sample-person": alex.id },
			});
			const nextYear = new Date();
			nextYear.setUTCFullYear(nextYear.getUTCFullYear() + 1);
			await later.clock.setFixedTime(nextYear);
			const reopened = await connect(later, alex.id);
			const lookup = reopened.getByLabel("Tool ID", { exact: true });
			await lookup.fill(id.toUpperCase());
			await lookup.press("Enter");
			const record = reopened.getByRole("region", { name: "Tool history" });
			await record
				.getByText("Responsibility handed off", { exact: true })
				.waitFor();
			assert.deepEqual(await record.locator("li > strong").allTextContents(), [
				"Registered",
				"Lent out",
				"Returned damaged",
				"Responsibility handed off",
			]);
			assert.equal(
				await record.getByText(maya.name, { exact: true }).count(),
				6,
			);
			await record.getByText(note, { exact: true }).waitFor();
			const history = app(later, alex.id).history({ id });
			const photoId = history.events?.find(
				(event) => event.action === "damaged",
			)?.photo.outputId;
			assert(photoId);
			const open = later.waitForEvent("popup");
			await record
				.getByRole("button", { name: "Open original damage photo" })
				.click();
			const popup = await open;
			await popup.waitForURL(
				`${server.origin}/outputs/${photoId}?sourceVersion=1`,
			);
			const original = await rpc<{ url: string }>(
				later,
				"osWorkspaces/resources/getFile",
				{
					workspaceId,
					resourceId: photoId,
				},
			);
			const photo = await later.request.get(
				new URL(original.url, server.origin).href,
			);
			assert(photo.ok());
			assert.deepEqual(await photo.body(), Buffer.from(bytes, "base64"));
			await popup.close();
			assert(
				await reopened
					.locator("body")
					.evaluate((body) => body.scrollWidth <= body.clientWidth),
			);
			if (process.env.WORKSHOP_PROOF_DIR) {
				const shot = `${process.env.WORKSHOP_PROOF_DIR}/workshop-tools-${width}.png`;
				await record.scrollIntoViewIfNeeded();
				await later.screenshot({ path: shot, fullPage: true });
			}
			console.log(
				`PASS at ${width} px: two registrations and loans, damage lockout, January checks, teammate handoff, chronological history and next-year original photo bytes`,
			);
			await later.close();
			await setup.close();
		}
	} finally {
		await browser.close();
	}
} finally {
	await server.stop();
}
