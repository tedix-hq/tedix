import assert from "node:assert/strict";
import { chromium } from "playwright";
import { startFixtureServer } from "./fixture-server";

const path = "/blueprints?view=explore";
const server = await startFixtureServer(path, { shared: false });
try {
	const browser = await chromium.launch();
	try {
		for (const width of [390, 1440]) {
			const page = await browser.newPage({
				viewport: { width, height: 900 },
				isMobile: width === 390,
				hasTouch: width === 390,
			});
			try {
				async function rpc<T>(method: string, input: unknown): Promise<T> {
					const response = await page.request.post(
						`${server.origin}/api/rpc/osWorkspaces/${method}`,
						{ data: { json: input } },
					);
					assert(response.ok(), `${method}: ${await response.text()}`);
					return (await response.json()).json;
				}
				const templateName = `Sheet dashboard ${width}`;
				const sourceName = `Source ${width}`;
				const { workspace: source } = await rpc<{ workspace: { id: string } }>(
					"workspaces/create",
					{ name: sourceName, visibility: "org" },
				);
				await rpc("outputs/create", {
					workspaceId: source.id,
					kind: "sheet",
					title: `October ${width}`,
					content: { kind: "sheet", columns: ["Count"], rows: [[42]] },
				});
				const { blueprint } = await rpc<{ blueprint: { id: string } }>(
					"blueprints/create",
					{ name: templateName },
				);
				const slots = [
					{ slot: "activity_sheet", label: "Activity sheet" },
					{ slot: "snapshots_sheet", label: "Snapshots sheet" },
				];
				await rpc("blueprints/revise", {
					blueprintId: blueprint.id,
					definition: {
						gadgets: [
							{
								name: "Dashboard",
								manifest: {
									entry: "tedix:runtime/v1",
									capabilities: [],
									resourceGrants: slots.map(({ slot }) => ({
										slot,
										operations: ["outputs.read"],
									})),
									config: { settings: { columns: { count: "Count" } } },
								},
								files: {
									"client.js": "document.body.textContent = 'Dashboard';",
								},
							},
						],
						requirements: {
							version: 1,
							skills: [],
							connections: [],
							policies: [],
							outputs: [],
							runtime: null,
							layout: null,
							resources: slots.map((slot) => ({
								...slot,
								providerId: "tedix",
								resourceType: "output",
								scopes: [],
								tokenScope: "tenant",
							})),
						},
					},
				});
				await rpc("blueprints/publish", { blueprintId: blueprint.id });
				await rpc("blueprints/setVisibility", {
					blueprintId: blueprint.id,
					visibility: "catalog",
				});

				const countWorkspaces = async () =>
					(await rpc<{ items: unknown[] }>("workspaces/list", { limit: 100 }))
						.items.length;
				const before = await countWorkspaces();
				await page.goto(`${server.origin}${path}`);
				await page.getByLabel("Search template gallery").fill(templateName);
				const name = page.getByRole("textbox", {
					name: `Workspace name for ${templateName}`,
				});
				const form = page.locator("form").filter({ has: name });
				const create = form.getByRole("button", { name: "Create workspace" });
				await name.fill(sourceName);
				const activity = form.getByRole("combobox", { name: "Activity sheet" });
				const snapshots = form.getByRole("combobox", {
					name: "Snapshots sheet",
				});
				assert.equal(await activity.innerText(), "Use sample data");
				await snapshots.click();
				await page
					.getByRole("option", { name: `October ${width} · ${sourceName}` })
					.click();
				await create.click();
				await form
					.getByText("That workspace name is already taken — pick another.")
					.waitFor();
				assert.equal(await name.inputValue(), sourceName);
				assert.equal(await countWorkspaces(), before);
				const button = await create.boundingBox();
				assert(
					button && button.x >= 0 && button.x + button.width <= width,
					"Create workspace fits the viewport",
				);
				if (process.env.TEDIX_GALLERY_PROOF_DIR)
					await page.screenshot({
						path: `${process.env.TEDIX_GALLERY_PROOF_DIR}/explore-${width}.png`,
					});
				await name.fill(`Dashboard ${width}`);
				const install = page.waitForResponse(
					(response) =>
						new URL(response.url()).pathname ===
						"/api/rpc/osWorkspaces/blueprints/instantiateFromGallery",
				);
				await create.click();
				const receipt = await install;
				assert(receipt.ok(), await receipt.text());
				const { workspace, gadgets } = (await receipt.json()).json;
				const link = form.getByRole("link", { name: "Open workspace" });
				await link.waitFor();
				assert.equal(
					await link.getAttribute("href"),
					`/workspace/${workspace.id}`,
				);
				assert(!(await form.innerText()).includes(workspace.id));
				const { items: sheets } = await rpc<{ items: { title: string }[] }>(
					"outputs/list",
					{ workspaceId: workspace.id, kind: "sheet" },
				);
				assert.deepEqual(sheets.map(({ title }) => title).sort(), [
					"Activity sheet (sample)",
					`October ${width}`,
				]);
				assert.equal(await countWorkspaces(), before + 1);
				await form.getByRole("link", { name: "Open app" }).click();
				await page
					.frameLocator('iframe[title="Dashboard"]')
					.frameLocator("iframe")
					.getByText("Dashboard", { exact: true })
					.waitFor();
				const opened = new URL(page.url());
				assert.equal(opened.pathname, `/workspace/${workspace.id}`);
				assert.equal(
					opened.searchParams.get("workpiece"),
					`gadget:${gadgets[0].gadget.id}`,
				);
				console.log(
					`Explore at ${width}px: opened the copied dashboard, copied both sheets, and preserved the form on refusal.`,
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
