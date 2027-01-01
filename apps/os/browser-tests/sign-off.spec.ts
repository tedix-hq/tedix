import { Database } from "bun:sqlite";
import assert from "node:assert/strict";
import { chromium } from "playwright";
import { buildSignOffStarter } from "../scripts/build-sign-off-starter";
import manifest from "../src/runtime-apps/sign-off/manifest.json";
import { App } from "../src/runtime-apps/sign-off/server.js";
import { startFixtureServer } from "./fixture-server";
import { routeSandboxProxy } from "./sandbox-proxy-router";

type Ref = { id: string };
type Revision = Ref & { revision: number; content: object };
const maya = { id: "sample-maya", name: "Maya Chen" };
const ren = { id: "sample-ren", name: "Ren Ortiz" };
const author = { id: "sample-author", name: "Sample Author" };
const { documentSlot } = manifest.config.settings;
const {
	gadgets: [starter],
} = await buildSignOffStarter();
assert(starter?.files);
const server = await startFixtureServer("/", { shared: false });
const shots = process.env.SIGN_OFF_SHOTS;

try {
	const browser = await chromium.launch();
	try {
		for (const width of [1280, 375]) {
			const viewport = { width, height: 900 };
			const setup = await browser.newPage({ viewport });
			async function rpc<T>(method: string, json: object): Promise<T> {
				const response = await setup.request.post(
					`${server.origin}/api/rpc/${method}`,
					{ data: { json } },
				);
				assert(response.ok(), `${method}: ${await response.text()}`);
				return (await response.json()).json;
			}
			const { workspace } = await rpc<{ workspace: Ref }>(
				"osWorkspaces/workspaces/create",
				{ name: "Supplier team", visibility: "private" },
			);
			const text = (price: string) => ({
				kind: "document",
				richText: {
					type: "doc",
					content: [
						{
							type: "paragraph",
							content: [{ type: "text", text: `Day rate: ${price} EUR.` }],
						},
					],
				},
			});
			const { output } = await rpc<{ output: Ref }>(
				"osWorkspaces/outputs/create",
				{
					workspaceId: workspace.id,
					title: "Price list",
					kind: "document",
					content: text("800"),
				},
			);
			const get = () =>
				rpc<{
					output: Ref & { title: string };
					currentRevision: Revision;
				}>("osWorkspaces/outputs/get", { outputId: output.id });
			const { gadget } = await rpc<{ gadget: Ref }>(
				"osWorkspaces/gadgets/create",
				{ workspaceId: workspace.id, name: starter.name },
			);
			await rpc("osWorkspaces/gadgets/revise", {
				workspaceId: workspace.id,
				gadgetId: gadget.id,
				manifest: starter.manifest,
				files: starter.files,
			});

			// The fixture cannot host Dynamic Workers. Run the app's real server
			// with an in-memory database and fixture file reads.
			const database = new Database(":memory:");
			const storage = {
				sql: {
					exec(query: string, ...values: (string | number)[]) {
						const rows = database.query(query).all(...values);
						return { toArray: () => rows };
					},
				},
			};
			const asked: string[] = [];
			const appFor = (id: string, kind = "user") =>
				new App(
					{ storage },
					{
						CONFIG: manifest.config,
						CALLER: {
							principal: { kind, id },
							actorUserId: id,
							role: "build",
						},
						TEDIX: {
							async outputsRead(slot: string) {
								assert.equal(slot, documentSlot);
								const { output, currentRevision } = await get();
								return {
									output,
									revision: {
										...currentRevision,
										accessEnvelope: JSON.stringify({
											version: 1,
											sources: [],
										}),
									},
								};
							},
							async outputsSignoff(
								_slot: string,
								input: { action: string; userId?: string },
							) {
								if (input.action === "ask") {
									asked.push(input.userId!);
									return { asked: true };
								}
								return {
									people: [maya, ren, author],
									mayStart: id === author.id,
								};
							},
						},
					},
				);
			const appUrl = `${server.origin}/workspace/${workspace.id}?workpiece=gadget%3A${gadget.id}&pane=workpiece`;
			async function open(person: { id: string }) {
				const page = await browser.newPage({ viewport });
				await routeSandboxProxy(page);
				await page.route("**/api/rpc/osAppRuntime/call", async (route) => {
					const { method, args } = route.request().postDataJSON().json;
					assert(["read", "start", "answer"].includes(method));
					const app = appFor(person.id);
					const result = await Reflect.apply(
						Reflect.get(app, method),
						app,
						args,
					);
					await route.fulfill({ json: { json: { result } } });
				});
				await page.goto(appUrl);
				const frame = page
					.frameLocator(`iframe[title="${starter!.name}"]`)
					.frameLocator("iframe");
				await frame.getByRole("heading", { name: "Price list" }).waitFor();
				return {
					frame,
					click: (name: string) => frame.getByRole("button", { name }).click(),
					see: (text: string | RegExp) =>
						frame.getByText(text).first().waitFor(),
					async refresh() {
						await frame.getByRole("button", { name: "Refresh" }).click();
					},
					async shot(name: string) {
						assert(
							await frame
								.locator("body")
								.evaluate((body) => body.scrollWidth <= body.clientWidth),
							`${name} scrolls sideways at ${width}px`,
						);
						if (shots)
							await page.screenshot({
								path: `${shots}/${name}-${width}.png`,
							});
					},
				};
			}

			const owner = await open(author);
			await owner.frame.getByLabel("Person 1").selectOption(maya.id);
			await owner.frame.getByLabel("Person 2").selectOption(ren.id);
			await owner.shot("choose");
			await owner.click("Start sign-off");
			await owner.see("Waiting for Maya Chen");
			assert.deepEqual(asked, [maya.id]);

			// The second person cannot answer before the first has said yes.
			const second = await open(ren);
			await second.see("Waiting for Maya Chen");
			assert.equal(
				await second.frame.getByRole("button", { name: /^Approve/ }).count(),
				0,
			);
			const round = (await appFor(ren.id).read()).signoff!;
			await assert.rejects(
				appFor(ren.id).answer({ id: round.id, step: 0, answer: "approved" }),
				/access/,
			);
			await assert.rejects(
				appFor(maya.id, "tedi").answer({
					id: round.id,
					step: 0,
					answer: "approved",
				}),
				/access/,
			);

			const first = await open(maya);
			await first.shot("my-turn");
			await first.click("Approve version 1");
			await first.see("Waiting for Ren Ortiz");
			assert.deepEqual(asked, [maya.id, ren.id]);

			await second.refresh();
			await second.frame
				.getByLabel("What needs to change")
				.fill("The day rate should be 850.");
			await second.click("Ask for changes");
			await second.see("Stopped: Ren Ortiz asked for changes");
			await owner.refresh();
			await owner.see("The day rate should be 850.");
			await owner.shot("stopped");

			await owner.click("Start again with version 1");
			await owner.see("Waiting for Maya Chen");
			await first.refresh();
			await first.click("Approve version 1");
			await first.see("Waiting for Ren Ortiz");
			await rpc("osWorkspaces/outputs/revise", {
				outputId: output.id,
				expectedRevision: 1,
				content: text("850"),
			});
			await second.refresh();
			await second.see(/belong to the older version 1/);
			assert.equal(
				await second.frame.getByRole("button", { name: /^Approve/ }).count(),
				0,
			);
			await owner.refresh();
			await owner.see(/belong to the older version 1/);
			await owner.shot("older-version");

			await owner.click("Start again with version 2");
			await owner.see("Waiting for Maya Chen");
			await first.refresh();
			await first.see("Day rate: 850 EUR.");
			await first.click("Approve version 2");
			await second.refresh();
			await second.click("Approve version 2");
			await second.see("Signed off by everyone");
			await second.shot("signed");
			for (const page of browser
				.contexts()
				.flatMap((context) => context.pages()))
				await page.close();
		}
	} finally {
		await browser.close();
	}
} finally {
	await server.stop();
}
