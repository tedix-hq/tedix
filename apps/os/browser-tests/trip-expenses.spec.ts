import assert from "node:assert/strict";
import { chromium, type Page } from "playwright";
import { WORKSPACE_REVENUE } from "../dev/local-fixtures/core";
import { buildReceiptReviewStarter } from "../scripts/build-receipt-review-starter";
import { App } from "../src/runtime-apps/receipt-review/server.js";
import { startFixtureServer } from "./fixture-server";
import { routeSandboxProxy } from "./sandbox-proxy-router";

type FileRef = { outputId: string; revisionId: string };
const {
	gadgets: [starter],
} = await buildReceiptReviewStarter({
	currency: "EUR",
	minorDigits: 2,
	people: ["Ana", "Ben", "Cleo"],
});
assert(starter?.files);
const server = await startFixtureServer("/", { shared: false });
const workspaceId = WORKSPACE_REVENUE;

async function rpc<T>(page: Page, method: string, json: unknown): Promise<T> {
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
			const options = {
				viewport: { width, height: 900 },
				hasTouch: width === 375,
				colorScheme: width === 375 ? ("dark" as const) : ("light" as const),
			};
			const traveller = await browser.newPage(options);
			const reviewer = await browser.newPage({
				...options,
				extraHTTPHeaders: { "x-tedix-sample-person": "demo-alex" },
			});
			await routeSandboxProxy(traveller);
			const { gadget } = await rpc<{ gadget: { id: string } }>(
				traveller,
				"osWorkspaces/gadgets/create",
				{ workspaceId, name: starter.name },
			);
			await rpc(traveller, "osWorkspaces/gadgets/revise", {
				workspaceId,
				gadgetId: gadget.id,
				expectedRevision: 0,
				manifest: starter.manifest,
				files: starter.files,
			});
			const store = new Map<string, unknown>();
			const pinned: FileRef[] = [];
			const app = new App(
				{
					storage: {
						kv: {
							get: (key: string) => structuredClone(store.get(key)),
							put: (key: string, value: unknown) =>
								store.set(key, structuredClone(value)),
							*list({ prefix }: { prefix: string }) {
								for (const [key, value] of store) {
									if (key.startsWith(prefix))
										yield [key, structuredClone(value)];
								}
							},
						},
					},
				},
				{
					CONFIG: starter.manifest.config,
					CALLER: {
						role: "build",
						principal: { kind: "user", id: "dev-operator" },
						actorUserId: "dev-operator",
						preview: false,
					},
					TEDIX: {
						async outputVersions(
							_slot: string,
							{ view, files }: { view: string; files: FileRef[] },
						) {
							if (view === "pin") pinned.push(...files);
							return {
								files: await Promise.all(
									files.map(async (ref) => {
										const { output, currentRevision } = await rpc<{
											output: { title: string; workspaceId: string };
											currentRevision: {
												id: string;
												revision: number;
												content: { file?: unknown };
											};
										}>(traveller, "osWorkspaces/outputs/get", {
											outputId: ref.outputId,
										});
										assert.equal(output.workspaceId, workspaceId);
										assert.equal(currentRevision.id, ref.revisionId);
										assert(currentRevision.content.file);
										return {
											...ref,
											title: output.title,
											revision: currentRevision.revision,
											status: "active",
											kind: "upload",
										};
									}),
								),
							};
						},
					},
				},
			);
			// Sample OS supplies Files and Decisions. Only the Dynamic Worker
			// and its restricted photo upload transport are stood in locally.
			await traveller.route("**/api/rpc/osAppRuntime/client", async (route) => {
				const response = await route.fetch();
				const { json } = await response.json();
				await route.fulfill({
					json: {
						json: { ...json, capabilities: starter.manifest.capabilities },
					},
				});
			});
			await traveller.route(
				"**/api/rpc/osWorkspaces/resources/*AppPhotoUpload",
				async (route) => {
					const {
						json: { gadgetId, session, ...input },
					} = route.request().postDataJSON();
					assert.equal(gadgetId, gadget.id);
					assert(String(session).startsWith(`fixture-only:${gadget.id}:`));
					const confirming = route
						.request()
						.url()
						.endsWith("/confirmAppPhotoUpload");
					const json = await rpc(
						traveller,
						confirming
							? "osWorkspaces/resources/confirmFileUpload"
							: "osWorkspaces/resources/requestFileUpload",
						{ ...input, ...(confirming && { document: true }) },
					);
					await route.fulfill({ json: { json } });
				},
			);
			await traveller.route("**/api/rpc/osAppRuntime/call", async (route) => {
				const { method, args } = route.request().postDataJSON().json;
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
						json: { code: "BAD_REQUEST", message: String(error) },
					});
				}
			});
			const path = `/workspace/${workspaceId}?pane=workpiece&workpiece=gadget%3A${gadget.id}`;
			await traveller.goto(server.origin + path);
			const frame = traveller
				.frameLocator('iframe[title="Trip expenses"]')
				.frameLocator("iframe");
			const field = (name: string) => frame.getByLabel(name, { exact: true });
			for (const [
				merchant,
				photoText,
				amount,
				currency,
				rate,
				payer,
				shares,
			] of [
				[
					"Lakeside Lodge",
					"EUR 99.01",
					"99.01",
					"EUR",
					"1",
					"Ana",
					["Ana", "Ben", "Cleo"],
				],
				[
					"Rail Desk",
					"CHF 20.00",
					"21.00",
					"CHF",
					"1.10",
					"Ben",
					["Ben", "Cleo"],
				],
			] as const) {
				const png = await traveller.evaluate(
					({ merchant, photoText }) => {
						const canvas = document.createElement("canvas");
						canvas.width = 220;
						canvas.height = 100;
						const ctx = canvas.getContext("2d")!;
						ctx.fillStyle = "#fff";
						ctx.fillRect(0, 0, 220, 100);
						ctx.fillStyle = "#000";
						ctx.font = "16px monospace";
						ctx.fillText(merchant, 12, 32);
						ctx.fillText(photoText, 12, 62);
						return canvas.toDataURL().split(",")[1]!;
					},
					{ merchant, photoText },
				);
				await field("Receipt photo").setInputFiles({
					name: `${merchant}.png`,
					mimeType: "image/png",
					buffer: Buffer.from(png, "base64"),
				});
				await field("Merchant").fill(merchant);
				await field("Receipt date").fill("2026-12-07");
				await field("Amount").fill(amount);
				await field("Currency code").fill(currency);
				await field("Rate (EUR per receipt currency unit)").fill(rate);
				await field("Paid by").selectOption(payer);
				for (const name of shares) await field(name).check();
				await frame
					.getByRole("button", { name: "Save receipt", exact: true })
					.click();
				await frame
					.getByRole("article", { name: `${payer} · ${merchant}.png` })
					.waitFor();
			}
			await frame
				.getByText("Trip total: EUR 122.11", { exact: true })
				.waitFor();
			const oldVersions = app
				.list()
				.trip!.expenses.map(({ id, version }) => ({ id, version }));
			const rail = frame.getByRole("article", { name: "Ben · Rail Desk.png" });
			await rail.getByRole("button", { name: "Correct amount" }).click();
			await rail.getByLabel("Corrected amount").fill("20.00");
			await rail
				.getByLabel("Correction reason")
				.fill("The rail photo says CHF 20.00.");
			await rail.getByRole("button", { name: "Save correction" }).click();
			await frame
				.getByText("Trip total: EUR 121.01", { exact: true })
				.waitFor();
			await frame
				.getByText("Ben owes Ana EUR 22.00", { exact: true })
				.waitFor();
			await frame
				.getByText("Cleo owes Ana EUR 44.00", { exact: true })
				.waitFor();
			await assert.rejects(
				app.prepareTrip({ versions: oldVersions }),
				/Receipts changed/,
			);
			await traveller.reload();
			await rail.getByText("Saved correction history").click();
			await rail
				.getByText("v1: CHF 21.00 → v2: CHF 20.00", { exact: true })
				.waitFor();
			await frame.getByRole("button", { name: "Choose a reviewer" }).click();
			await field("Reviewer").selectOption({ label: "Alex" });
			if (!(await field("Decision project").inputValue()))
				await field("Decision project").selectOption({ index: 1 });
			assert(
				await frame
					.locator("body")
					.evaluate((body) => body.scrollWidth <= body.clientWidth),
			);
			const sent = traveller.waitForResponse(
				(response) =>
					response.url().endsWith("/workInteractions/create") && response.ok(),
			);
			await frame.getByRole("button", { name: "Send for review" }).click();
			const { json: request } = await (await sent).json();
			assert.equal(request.requestedFromId, "demo-alex");
			assert.equal(pinned.length, 2);
			assert.match(request.subject, /EUR 121\.01 \(snapshot /);
			await frame.getByText("Review sent to Alex.").waitFor();
			const evidence = process.env.TRIP_PROOF_DIR;
			if (evidence) {
				await frame
					.getByRole("heading", { name: "Suggested transfers" })
					.scrollIntoViewIfNeeded();
				await traveller.screenshot({
					path: `${evidence}/trip-balances-${width}.png`,
				});
			}

			const sources = request.metadata.decisionSources as {
				id: string;
				revisionId: string;
				title: string;
			}[];
			const claim = await rpc<{
				currentRevision: {
					id: string;
					content: { blocks: { text: string }[] };
				};
			}>(reviewer, "osWorkspaces/outputs/get", { outputId: sources[0]!.id });
			assert.equal(claim.currentRevision.id, sources[0]!.revisionId);
			for (const photo of pinned) {
				assert(
					claim.currentRevision.content.blocks.some(({ text }) =>
						text.includes(`/outputs/${photo.outputId}?sourceVersion=1`),
					),
				);
			}
			assert(
				claim.currentRevision.content.blocks.some(({ text }) =>
					text.includes("CHF 21.00 → CHF 20.00"),
				),
			);
			await rail.getByRole("button", { name: "Correct amount" }).click();
			await rail.getByLabel("Corrected amount").fill("19.00");
			await rail
				.getByLabel("Correction reason")
				.fill("Testing a later draft revision.");
			await rail.getByRole("button", { name: "Save correction" }).click();
			await frame
				.getByText("The request sent to Alex covers an earlier version.")
				.waitFor();
			const decisionPath = `/work/interactions/${request.id}`;
			await traveller.goto(server.origin + decisionPath);
			await traveller.getByText("Waiting for the named reviewer.").waitFor();
			assert.equal(
				await traveller.getByRole("button", { name: "Save Yes" }).count(),
				0,
			);
			await reviewer.goto(server.origin + decisionPath);
			const reason = reviewer.getByRole("textbox", {
				name: "Reason for your decision",
			});
			await reason.fill(
				"I checked both original receipts and the corrected rail amount.",
			);
			await reviewer
				.getByRole("button", { name: sources[0]!.title, exact: true })
				.click();
			const preview = reviewer.getByRole("dialog");
			await preview.getByText(/Cleo owes Ana EUR 44.00/).waitFor();
			for (const photo of pinned) {
				await preview
					.locator(`a[href="/outputs/${photo.outputId}?sourceVersion=1"]`)
					.waitFor();
			}
			await reviewer.keyboard.press("Escape");
			await reviewer
				.getByRole("button", { name: sources[1]!.title, exact: true })
				.click();
			await preview.getByText("Receipt 2 · v2", { exact: true }).waitFor();
			await preview.getByText("20.00", { exact: true }).waitFor();
			await reviewer.keyboard.press("Escape");
			assert(
				await reviewer.evaluate(
					() => document.documentElement.scrollWidth <= innerWidth,
				),
			);
			const answered = reviewer.waitForResponse(
				(response) =>
					response.url().endsWith("/workInteractions/respond") && response.ok(),
			);
			await reviewer.getByRole("button", { name: "Save Yes" }).click();
			const {
				json: { response },
			} = await (await answered).json();
			assert.equal(response.respondedById, "demo-alex");
			assert.equal(response.metadata.cardAction, "yes");
			await reviewer
				.locator("[data-decision-outcome]")
				.getByText(/By Alex/)
				.waitFor();
			if (evidence) {
				await reviewer.screenshot({
					path: `${evidence}/trip-approved-${width}.png`,
				});
			}
			await traveller.close();
			await reviewer.close();
			console.log(
				`PASS at ${width}px: receipt photos, corrected CHF amount, balanced EUR transfers and Alex's saved Yes on pinned sources.`,
			);
		}
	} finally {
		await browser.close();
	}
} finally {
	await server.stop();
}
