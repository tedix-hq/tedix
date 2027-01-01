import assert from "node:assert/strict";
import { chromium, type Page } from "playwright";
import { buildReceiptReviewStarter } from "../scripts/build-receipt-review-starter";
import { App } from "../src/runtime-apps/receipt-review/server.js";
import { startFixtureServer } from "./fixture-server";
import { routeSandboxProxy } from "./sandbox-proxy-router";

type FileRef = { outputId: string; revisionId: string };
type PhotoReceipt = { name: string; mimeType: string; buffer: Buffer };
type FileRevision = FileRef & {
	title: string;
	revision: number;
	kind: string;
	status: string;
};

const {
	gadgets: [starter],
} = await buildReceiptReviewStarter();
assert(starter?.files);
assert.deepEqual(
	starter.manifest.operations?.map(({ name }) => name),
	["list", "submit", "reply", "review"],
);

async function fixturePhoto(
	page: Page,
	name: string,
	text: string,
	blurry = false,
): Promise<PhotoReceipt> {
	const content = await page.evaluate(
		({ text, blurry }) => {
			const canvas = document.createElement("canvas");
			canvas.width = 200;
			canvas.height = 254;
			const ctx = canvas.getContext("2d")!;
			ctx.fillStyle = "#faf6ed";
			ctx.fillRect(0, 0, 200, 254);
			ctx.fillStyle = "#26292d";
			ctx.font = "15px monospace";
			ctx.filter = blurry ? "blur(4px)" : "none";
			for (const [index, line] of text.split("\n").entries()) {
				ctx.fillText(line, 14, 30 + index * 24);
			}
			return canvas.toDataURL("image/png").split(",")[1]!;
		},
		{ text, blurry },
	);
	return {
		name,
		mimeType: "image/png",
		buffer: Buffer.from(content, "base64"),
	};
}

const server = await startFixtureServer("/", { shared: false });
try {
	const browser = await chromium.launch();
	try {
		for (const width of [1280, 375]) {
			const context = await browser.newContext({
				viewport: { width, height: 900 },
			});
			const page = await context.newPage();
			page.setDefaultTimeout(30_000);
			await routeSandboxProxy(page);
			const remote = new Set<string>();
			context.on("request", (request) => {
				if (
					/^https?:/.test(request.url()) &&
					!request.url().startsWith(server.origin)
				)
					remote.add(request.url());
			});

			async function rpc<T>(method: string, input: unknown): Promise<T> {
				const response = await page.request.post(
					server.origin + "/api/rpc/osWorkspaces/" + method,
					{ data: { json: input } },
				);
				assert(response.ok(), method + ": " + (await response.text()));
				return (await response.json()).json;
			}
			const { workspace } = await rpc<{ workspace: { id: string } }>(
				"workspaces/create",
				{
					name: "Receipt review " + width,
					visibility: "private",
				},
			);
			const { gadget } = await rpc<{ gadget: { id: string } }>(
				"gadgets/create",
				{
					workspaceId: workspace.id,
					name: starter.name,
				},
			);
			await rpc("gadgets/revise", {
				workspaceId: workspace.id,
				gadgetId: gadget.id,
				manifest: starter.manifest,
				files: starter.files,
			});

			const storage = new Map<string, unknown>();
			const files = new Map<string, FileRevision>();
			const appFor = (
				id: string,
				role: "owner" | "build" | "use",
				kind = "user",
			) =>
				new App(
					{
						storage: {
							kv: {
								get: (key: string) => structuredClone(storage.get(key)),
								put: (key: string, value: unknown) =>
									storage.set(key, structuredClone(value)),
								*list({ prefix }: { prefix: string }) {
									for (const [key, value] of storage) {
										if (key.startsWith(prefix))
											yield [key, structuredClone(value)];
									}
								},
							},
						},
					},
					{
						CALLER: {
							principal: { kind, id },
							actorUserId: kind === "tedi" ? null : id,
							role,
							preview: false,
						},
						TEDIX: {
							outputVersions: async (
								_slot: string,
								request: { view: string; files: FileRef[] },
							) => {
								const versions = [];
								for (const ref of request.files) {
									const { output, currentRevision } = await rpc<{
										output: { title: string; workspaceId: string };
										currentRevision: {
											id: string;
											revision: number;
											content: { file?: unknown };
										};
									}>("outputs/get", { outputId: ref.outputId });
									if (
										output.workspaceId === workspace.id &&
										currentRevision.id === ref.revisionId &&
										currentRevision.content.file
									) {
										const version = {
											...ref,
											title: output.title,
											revision: currentRevision.revision,
											status: "active",
											kind: "upload",
										};
										files.set(ref.outputId, version);
										versions.push(version);
									}
								}
								return { files: versions };
							},
						},
					},
				);
			let actor = "Reviewer";
			let sharedSession = "";
			const sharedUploads: string[] = [];
			await page.route("**/api/rpc/osCollaborators/access", async (route) => {
				const response = await route.fetch();
				const { json } = await response.json();
				await route.fulfill({
					json: {
						json: {
							...json,
							role: actor === "Reviewer" ? "build" : "use",
						},
					},
				});
			});
			await page.route("**/api/rpc/osCollaborators/open", async (route) => {
				const response = await route.fetch();
				const { json } = await response.json();
				const role = actor === "Reviewer" ? "build" : "use";
				await route.fulfill({
					json: {
						json: {
							...json,
							role,
							isOwner: role === "build",
							capability: { ...json.capability, role },
							apps: [
								{
									id: gadget.id,
									name: starter.name,
									entry: starter.manifest.entry,
								},
							],
						},
					},
				});
			});
			await page.route("**/api/rpc/osAppRuntime/client", async (route) => {
				const response = await route.fetch();
				const { json } = await response.json();
				sharedSession = json.session;
				await route.fulfill({
					json: {
						json: {
							...json,
							role: actor === "Reviewer" ? "build" : "use",
							capabilities: starter.manifest.capabilities,
						},
					},
				});
			});
			// The browser uses the real shared app bridge and sends bytes to the
			// local Files fixture. The API test exercises server-side authorization.
			await page.route(
				"**/api/rpc/osWorkspaces/resources/*AppPhotoUpload",
				async (route) => {
					const {
						json: { gadgetId, workspaceId, session, ...input },
					} = route.request().postDataJSON();
					assert.equal(gadgetId, gadget.id);
					assert.equal(workspaceId, workspace.id);
					assert.equal(session, sharedSession);
					const confirming = route
						.request()
						.url()
						.endsWith("/confirmAppPhotoUpload");
					const json = await rpc(
						confirming
							? "resources/confirmFileUpload"
							: "resources/requestFileUpload",
						{ workspaceId, ...input, ...(confirming && { document: true }) },
					);
					if (confirming) sharedUploads.push(actor);
					await route.fulfill({ json: { json } });
				},
			);
			// The no-account OS fixture serves real Files and the app sandbox.
			// Its Dynamic Worker stand-in invokes the shipped App with scoped fixture callers.
			await page.route("**/api/rpc/osAppRuntime/call", async (route) => {
				const { method, args } = route.request().postDataJSON().json;
				const app = appFor(actor, actor === "Reviewer" ? "owner" : "use");
				try {
					const result = await Reflect.apply(
						Reflect.get(app, method),
						app,
						args,
					);
					await route.fulfill({ json: { json: { result } } });
				} catch (error) {
					await route.fulfill({
						status: 400,
						json: { json: { code: "BAD_REQUEST", message: String(error) } },
					});
				}
			});

			const url = server.origin + "/shared/workspace/" + workspace.id;
			const frame = page
				.frameLocator('iframe[title="Receipt review"]')
				.frameLocator("iframe");
			const row = (name: string) => frame.getByRole("article", { name });
			const button = (name: string) =>
				frame.getByRole("button", { name, exact: true });
			const openAs = async (who: string) => {
				actor = who;
				await page.goto(url);
				if (who !== "Reviewer") {
					await page.getByText("Can use", { exact: true }).waitFor();
					assert.equal(
						await page.getByRole("button", { name: "Open workspace" }).count(),
						0,
					);
				}
				await frame
					.getByRole("heading", {
						name: who === "Reviewer" ? "Review queue" : "Your receipts",
					})
					.waitFor();
			};
			const fields = (scope: typeof frame | ReturnType<typeof row>) => ({
				merchant: scope.getByLabel("Merchant", { exact: true }),
				date: scope.getByLabel("Receipt date", { exact: true }),
				amount: scope.getByLabel("Amount", { exact: true }),
				currency: scope.getByLabel("Currency code", { exact: true }),
			});

			await openAs("Ada");
			const ada = await fixturePhoto(
				page,
				"ada-blurry.png",
				"PAPER SHOP\n2026-12-04\nEUR 12.40",
				true,
			);
			const retake = await fixturePhoto(
				page,
				"ada-retake.png",
				"PAPER SHOP\n2026-12-04\nEUR 12.40",
			);
			const bo = await fixturePhoto(
				page,
				"bo.png",
				"RAIL DESK\n2026-12-08\nEUR 22.50",
			);
			const cy = await fixturePhoto(
				page,
				"cy.png",
				"BASEL TAXI\n2026-12-12\nCHF 31.75",
			);
			const dee = await fixturePhoto(page, "dee.png", "MARKET\nEUR 18.20");
			const eli = await fixturePhoto(
				page,
				"eli.png",
				"BIKE REPAIR\n2026-12-19\nEUR [unreadable]",
			);
			async function send(
				who: string,
				photo: PhotoReceipt,
				merchant: string,
				date: string,
				amount: string,
				currency: string,
			) {
				await button("Send receipt").waitFor();
				await frame.getByLabel("Your name", { exact: true }).fill(who);
				await frame
					.getByLabel("Receipt photo", { exact: true })
					.setInputFiles(photo);
				await fields(frame).merchant.fill(merchant);
				await fields(frame).date.fill(date);
				await fields(frame).amount.fill(amount);
				await fields(frame).currency.fill(currency);
				await button("Send receipt").click();
				await row(who + " · " + photo.name)
					.getByText("Needs review", { exact: true })
					.waitFor();
			}
			await send("Ada", ada, "Paper Shop", "2026-12-04", "", "EUR");
			await openAs("Bo");
			await send("Bo", bo, "Rail Desk", "2026-12-08", "22.50", "EUR");
			await send(
				"Bo",
				{ ...bo, name: "bo-renamed.png" },
				"Rail Desk",
				"2026-12-08",
				"22.50",
				"EUR",
			);
			await openAs("Cy");
			await send("Cy", cy, "Basel Taxi", "2026-12-12", "31.75", "CHF");
			await openAs("Dee");
			await send("Dee", dee, "Market", "", "18.20", "EUR");
			await openAs("Eli");
			await send("Eli", eli, "Bike Repair", "2026-12-19", "", "EUR");
			assert.equal(
				await frame.getByRole("article").count(),
				1,
				"Contributors only see their rows",
			);

			await openAs("Reviewer");
			const adaRow = row("Ada · ada-blurry.png");
			const originalPopup = page.waitForEvent("popup");
			await adaRow.getByRole("button", { name: /Open original/ }).click();
			const original = await originalPopup;
			const adaFile = [...files.values()].find(
				(file) => file.title === ada.name,
			)!;
			await original.waitForURL(
				new RegExp("/outputs/" + adaFile.outputId + "\\?sourceVersion=1"),
			);
			const raw = original.locator("img").filter({ visible: true });
			await raw.first().waitFor();
			await original.close();

			async function request(name: string, reason: string) {
				const current = row(name);
				await current
					.getByRole("button", { name: "Ask for correction" })
					.click();
				await current.getByLabel("What needs correcting?").fill(reason);
				await current.getByRole("button", { name: "Send request" }).click();
				await current
					.getByText("Correction requested", { exact: true })
					.waitFor();
			}
			await request(
				"Ada · ada-blurry.png",
				"Please retake the blurry photo and confirm the amount.",
			);
			await request(
				"Dee · dee.png",
				"Please confirm the date from the original.",
			);

			await openAs("Ada");
			await adaRow
				.getByRole("button", { name: "Reply with correction" })
				.click();
			await adaRow
				.getByLabel("Reply", { exact: true })
				.fill("Clearer photo. The amount is EUR 12.40.");
			await adaRow.getByLabel("Retake photo (optional)").setInputFiles(retake);
			await fields(adaRow).amount.fill("12.40");
			await adaRow.getByRole("button", { name: "Send reply" }).click();
			await adaRow.getByText("Reply ready to match", { exact: true }).waitFor();

			await openAs("Dee");
			const deeRow = row("Dee · dee.png");
			await deeRow
				.getByRole("button", { name: "Reply with correction" })
				.click();
			await deeRow
				.getByLabel("Reply", { exact: true })
				.fill("The receipt is dated 16 December.");
			await fields(deeRow).date.fill("2026-12-16");
			await deeRow.getByRole("button", { name: "Send reply" }).click();
			await deeRow.getByText("Reply ready to match", { exact: true }).waitFor();

			await openAs("Reviewer");
			const copy = row("Bo · bo-renamed.png");
			await copy.getByText(/Same photo bytes/).waitFor();
			assert.equal(
				await copy.getByRole("button", { name: "Mark reviewed" }).count(),
				0,
			);
			await copy.getByRole("button", { name: "Exclude as copy" }).click();
			await copy.getByText("Excluded as a copy", { exact: true }).waitFor();
			await copy.getByRole("button", { name: /Open original/ }).waitFor();
			for (const corrected of [adaRow, deeRow]) {
				await corrected
					.getByRole("button", { name: "Match reply to receipt" })
					.click();
				await corrected.getByText("Needs review", { exact: true }).waitFor();
				await corrected
					.getByText("Matched corrections", { exact: true })
					.waitFor();
			}

			const retakePopup = page.waitForEvent("popup");
			await adaRow
				.getByRole("button", {
					name: "Open retake · ada-retake.png",
					exact: true,
				})
				.click();
			const matched = await retakePopup;
			const retakeFile = [...files.values()].find(
				(file) => file.title === retake.name,
			)!;
			await matched.waitForURL(
				new RegExp("/outputs/" + retakeFile.outputId + "\\?sourceVersion=1"),
			);
			await matched.locator("img").filter({ visible: true }).first().waitFor();
			await matched.close();

			for (const name of [
				"Ada · ada-blurry.png",
				"Bo · bo.png",
				"Cy · cy.png",
				"Dee · dee.png",
			]) {
				const current = row(name);
				await current.getByRole("button", { name: "Mark reviewed" }).click();
				await current.getByText("Reviewed", { exact: true }).waitFor();
			}
			await frame.getByText("EUR 53.10", { exact: true }).waitFor();
			await frame.getByText("CHF 31.75", { exact: true }).waitFor();
			await frame.getByText("4 counted · 1 open", { exact: true }).waitFor();
			const eliRow = row("Eli · eli.png");
			await eliRow.getByText("Missing", { exact: true }).waitFor();
			assert.equal(
				await eliRow.getByRole("button", { name: "Mark reviewed" }).count(),
				0,
			);

			// App operations use the same state and role checks for user-backed agents and tedis.
			const reviewer = appFor("Reviewer", "owner");
			const reviewed = reviewer.list().rows;
			const pending = reviewed.find(
				({ contributor }) => contributor === "Eli",
			)!;
			await assert.rejects(
				reviewer.review({
					id: pending.id,
					version: pending.version,
					action: "approve",
				}),
				/must be supplied/,
			);
			const contributor = appFor("Eli", "use");
			await assert.rejects(
				contributor.review({
					id: pending.id,
					version: pending.version,
					action: "request",
					reason: "Rejected",
				}),
				/Only workspace reviewers/,
			);
			const tedi = appFor("receipts-tedi", "build", "tedi");
			assert.deepEqual(tedi.list().totals, [
				{ currency: "CHF", amount: "31.75" },
				{ currency: "EUR", amount: "53.10" },
			]);
			await assert.rejects(
				tedi.review({
					id: pending.id,
					version: pending.version - 1,
					action: "request",
					reason: "Stale",
				}),
				/receipt changed/,
			);
			const requested = await tedi.review({
				id: pending.id,
				version: pending.version,
				action: "request",
				reason: "Can you read the amount on the paper receipt?",
			});
			const replied = await contributor.reply({
				id: pending.id,
				version: requested.version,
				note: "The amount is still unreadable.",
			});
			const workspaceAgent = appFor("Reviewer", "owner", "external_agent");
			await workspaceAgent.review({
				id: pending.id,
				version: replied.version,
				action: "match",
			});
			const unresolved = reviewer
				.list()
				.rows.find(({ id }) => id === pending.id)!;
			assert.equal(unresolved.details.amount, "");
			assert.equal(unresolved.corrections[0].previousDetails.amount, "");
			assert.equal(unresolved.status, "pending");

			for (const expected of [
				ada,
				retake,
				bo,
				{ ...bo, name: "bo-renamed.png" },
				cy,
				dee,
				eli,
			]) {
				const file = [...files.values()].find(
					({ title }) => title === expected.name,
				)!;
				const result = await rpc<{ url: string }>("resources/getFile", {
					workspaceId: workspace.id,
					resourceId: file.outputId,
				});
				const source = await page.request.get(
					new URL(result.url, server.origin).href,
				);
				assert(source.ok(), "Original missing: " + expected.name);
				assert.deepEqual(
					await source.body(),
					expected.buffer,
					"Original bytes differ: " + expected.name,
				);
			}
			assert(
				await frame
					.locator("main")
					.evaluate((node) => node.scrollWidth <= node.clientWidth),
			);
			assert.equal(
				sharedUploads.filter((who) => who === "Ada").length,
				2,
				"Ada's original and retake used the shared upload API",
			);
			assert.deepEqual(
				[...remote],
				[],
				"The local fixture must not contact a remote service",
			);
			if (process.env.RECEIPT_REVIEW_PROOF_DIR) {
				await frame
					.getByRole("heading", { name: "Reviewed totals" })
					.scrollIntoViewIfNeeded();
				await page.screenshot({
					path:
						process.env.RECEIPT_REVIEW_PROOF_DIR +
						"/receipt-review-" +
						width +
						".png",
				});
			}
			console.log(
				"PASS " +
					width +
					"px: five contributors, 7 unchanged image files, renamed copy, matched retake and date reply, CHF/EUR totals, unresolved amount and role/version checks",
			);
			await context.close();
		}
	} finally {
		await browser.close();
	}
} finally {
	await server.stop();
}
