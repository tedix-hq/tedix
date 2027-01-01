import assert from "node:assert/strict";
import type {
	OsOutputContent,
	OsOutputRevision,
} from "@tedix/api-contract/schemas/os-output-content";
import { chromium, type Page } from "playwright";
import { buildQuoteHandoffStarter } from "../scripts/build-quote-handoff-starter";
import { App } from "../src/runtime-apps/quote-handoff/server.js";
import { startFixtureServer } from "./fixture-server";
import { routeSandboxProxy } from "./sandbox-proxy-router";

const {
	gadgets: [starter],
} = await buildQuoteHandoffStarter();
assert(starter?.files);
const server = await startFixtureServer("/", { shared: false });
type Read = {
	output: { id: string; kind: string };
	currentRevision: OsOutputRevision;
};
type Ref = { outputId: string; revisionId: string };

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
			const viewport = { width, height: 900 };
			const owner = await browser.newPage({ viewport });
			const teammate = await browser.newPage({
				viewport,
				extraHTTPHeaders: { "x-tedix-sample-person": "demo-alex" },
			});
			const call = <T>(method: string, input: object) =>
				rpc<T>(owner, method, input);
			const { workspace } = await call<{ workspace: { id: string } }>(
				"osWorkspaces/workspaces/create",
				{
					name: `Fictional print shop ${width}`,
					visibility: "org",
				},
			);
			const columns = [
				"Item",
				"Currency",
				"Quantity",
				"Unit price",
				"Unit",
				"Tax rate",
				"Net",
				"Tax",
				"Gross",
			];
			const before = [
				[
					"Window sign",
					"EUR",
					"2",
					"120.00",
					"each",
					"19%",
					"240.00",
					"45.60",
					"285.60",
				],
				["Total", "EUR", "", "", "", "", "240.00", "45.60", "285.60"],
			];
			const accepted = [
				[
					"Window sign",
					"EUR",
					"3",
					"120.00",
					"each",
					"19%",
					"360.00",
					"68.40",
					"428.40",
				],
				["Total", "EUR", "", "", "", "", "360.00", "68.40", "428.40"],
			];
			const sheet = (rows: string[][]) => ({
				kind: "sheet" as const,
				columns,
				rows,
			});
			const priceSheet = (price: string) => ({
				kind: "sheet" as const,
				columns: ["Item", "Price"],
				rows: [["Window sign", price]],
			});
			const create = async (title: string, content: { kind: string }) =>
				(
					await call<Read>("osWorkspaces/outputs/create", {
						workspaceId: workspace.id,
						title,
						kind: content.kind,
						content,
					})
				).output.id;
			const blank = { kind: "document", blocks: [] };
			const ids = {
				quote: await create("Quote", sheet(before)),
				price: await create("Price sheet", priceSheet("120.00")),
				order: await create("Order", blank),
				invoice_draft: await create("Invoice draft", blank),
			};
			const orderHref = `/outputs/${ids.order}`;
			const task = await call<{ id: string }>("workItems/create", {
				title: `Print the signs ${width}`,
				description: `Open the [saved order](${orderHref}?sourceVersion=2) for the accepted figures.`,
			});
			const { gadget } = await call<{ gadget: { id: string } }>(
				"osWorkspaces/gadgets/create",
				{ workspaceId: workspace.id, name: starter.name },
			);
			await call("osWorkspaces/gadgets/revise", {
				workspaceId: workspace.id,
				gadgetId: gadget.id,
				expectedRevision: 0,
				manifest: starter.manifest,
				files: starter.files,
			});

			// Sample OS has no Dynamic Worker. Run the installed server module
			// against real fixture revisions behind the app.call bridge.
			const store = new Map<string, unknown>();
			let lostOrderResponse = width === 1440;
			const settings = starter.manifest.config;
			const get = (page: Page, outputId: string) =>
				rpc<Read>(page, "osWorkspaces/outputs/get", { outputId });
			const revise = (
				outputId: string,
				content: object,
				expectedRevision?: number,
			) =>
				call<{ output: Read["output"]; revision: OsOutputRevision }>(
					"osWorkspaces/outputs/revise",
					{ outputId, content, expectedRevision },
				);
			const app = new App(
				{
					storage: {
						kv: {
							get: (key: string) => structuredClone(store.get(key)),
							put: (key: string, value: unknown) =>
								store.set(key, structuredClone(value)),
						},
					},
				},
				{
					CONFIG: settings,
					CALLER: {
						role: "owner",
						principal: { kind: "user", id: "dev-operator" },
						actorUserId: "dev-operator",
					},
					TEDIX: {
						async outputsRead(slot: keyof typeof ids) {
							const { output, currentRevision } = await get(owner, ids[slot]);
							return {
								output,
								revision: {
									...currentRevision,
									accessEnvelope: '{"version":1,"sources":[]}',
								},
							};
						},
						async outputsWrite(
							slot: keyof typeof ids,
							args: {
								expectedOutputId: string;
								expectedRevision: number;
								content: OsOutputContent;
							},
						) {
							assert.equal(args.expectedOutputId, ids[slot]);
							const result = await revise(
								ids[slot],
								args.content,
								args.expectedRevision,
							);
							if (slot === "order" && lostOrderResponse) {
								lostOrderResponse = false;
								throw new Error("simulated lost write response");
							}
							return result;
						},
						async outputVersions(_slot: string, { files }: { files: Ref[] }) {
							return {
								files: await Promise.all(
									files.map(async ({ outputId, revisionId }) => {
										const { revisions } = await call<{
											revisions: OsOutputRevision[];
										}>("osWorkspaces/outputs/history", {
											outputId,
											revisionId,
										});
										assert(revisions.some(({ id }) => id === revisionId));
										return { outputId, revisionId, status: "active" };
									}),
								),
							};
						},
					},
				},
			);
			await routeSandboxProxy(owner);
			await owner.route("**/api/rpc/osAppRuntime/call", async (route) => {
				const { method, args } = route.request().postDataJSON().json;
				assert(
					starter.manifest.operations?.some(({ name }) => name === method),
				);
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
						json: { code: "BAD_REQUEST", message: (error as Error).message },
					});
				}
			});
			await owner.goto(
				`${server.origin}/workspace/${workspace.id}?pane=workpiece&workpiece=gadget%3A${gadget.id}`,
			);
			const frame = owner
				.frameLocator('iframe[title="Quote handoff"]')
				.frameLocator("iframe");
			await frame.getByText("285.60", { exact: true }).first().waitFor();
			const revised = await revise(ids.quote, sheet(accepted));
			await frame
				.getByLabel("Delivery Work links (one per line)")
				.fill(`${server.origin}/work/items/${task.id}`);
			await frame
				.getByLabel("The customer accepted this exact quote version.")
				.check();
			await frame
				.getByRole("button", { name: "Create order and invoice draft" })
				.click();
			await frame
				.getByRole("alert")
				.filter({ hasText: /A Sheet changed|could not complete/ })
				.waitFor();
			assert.equal((await get(owner, ids.order)).currentRevision.revision, 1);
			await frame.getByRole("button", { name: "Reload" }).click();
			await frame.getByText("428.40", { exact: true }).first().waitFor();
			await frame
				.getByLabel("The customer accepted this exact quote version.")
				.check();
			await frame
				.getByRole("button", { name: "Create order and invoice draft" })
				.click();
			if (width === 1440) {
				await frame
					.getByRole("alert")
					.filter({ hasText: /could not complete/ })
					.waitFor();
				await frame.getByRole("button", { name: "Reload" }).click();
				await frame
					.getByRole("button", { name: "Finish creating the documents" })
					.click();
			}
			await frame.getByText("Order and invoice draft saved.").waitFor();
			assert.equal(
				await frame
					.getByRole("textbox", { name: "Order", exact: true })
					.inputValue(),
				`[Order](${orderHref}?sourceVersion=2)`,
			);
			assert.equal(
				await frame
					.locator("html")
					.evaluate((node) => node.scrollWidth <= window.innerWidth),
				true,
			);
			await revise(ids.price, priceSheet("500.00"));
			await revise(ids.quote, sheet(before));

			await teammate.goto(`${server.origin}/work/items/${task.id}`);
			const taskOrder = teammate.getByRole("link", { name: "saved order" });
			await taskOrder.waitFor();
			assert.equal(
				new URL((await taskOrder.getAttribute("href"))!, server.origin)
					.pathname,
				orderHref,
			);
			await taskOrder.click();
			const orderData = await get(teammate, ids.order);
			assert.equal(orderData.currentRevision.revision, 2);
			const invoiceLink = teammate.getByRole("link", {
				name: "Invoice draft",
				exact: true,
			});
			const acceptedLink = teammate.getByRole("link", {
				name: "Accepted quote version",
				exact: true,
			});
			await acceptedLink.waitFor();
			assert.equal(
				await acceptedLink.getAttribute("href"),
				`/outputs/${ids.quote}?sourceVersion=${revised.revision.revision}`,
			);
			assert.equal(
				await teammate
					.getByRole("link", { name: "Price sheet version" })
					.getAttribute("href"),
				`/outputs/${ids.price}?sourceVersion=1`,
			);
			assert.equal(
				await teammate
					.getByRole("link", { name: "Delivery task 1" })
					.getAttribute("href"),
				`/work/items/${task.id}`,
			);
			const quoteHref = (await acceptedLink.getAttribute("href"))!;
			const invoiceHref = (await invoiceLink.getAttribute("href"))!;
			assert.equal(
				invoiceHref,
				`/outputs/${ids.invoice_draft}?sourceVersion=2`,
			);
			for (const data of [orderData, await get(teammate, ids.invoice_draft)]) {
				assert.equal(data.currentRevision.revision, 2);
				const content = data.currentRevision.content;
				assert.equal(content.kind, "document");
				if (content.kind !== "document")
					throw new Error("Expected a native Doc");
				assert.deepEqual(
					content.blocks.find((block) => block.type === "table")?.rows,
					accepted,
				);
			}
			await teammate.goto(new URL(quoteHref, server.origin).href);
			await teammate.getByText("428.40", { exact: true }).first().waitFor();
			await teammate.goto(new URL(invoiceHref, server.origin).href);
			await teammate.getByText("428.40", { exact: true }).first().waitFor();
			const proof = process.env.QUOTE_HANDOFF_PROOF;
			if (proof)
				await teammate.screenshot({ path: `${proof}/invoice-${width}.png` });
			await owner.close();
			await teammate.close();
			console.log(
				`${width}px: exact quote, order and invoice figures; teammate recovered both saved files from delivery Work`,
			);
		}
	} finally {
		await browser.close();
	}
} finally {
	await server.stop();
}
