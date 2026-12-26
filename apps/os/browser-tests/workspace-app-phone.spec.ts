import assert from "node:assert/strict";
import { chromium } from "playwright";
import { startFixtureServer } from "./fixture-server";

const appName = "Revenue Dashboard";
const server = await startFixtureServer();
try {
	const browser = await chromium.launch();
	try {
		const page = await browser.newPage({
			viewport: { width: 390, height: 844 },
			isMobile: true,
			hasTouch: true,
			reducedMotion: "reduce",
		});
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
			{ name: "Revenue Operations", visibility: "private" },
		);
		const { gadget } = await rpc<{ gadget: { id: string } }>("gadgets/create", {
			workspaceId: workspace.id,
			name: appName,
		});
		await rpc("gadgets/revise", {
			workspaceId: workspace.id,
			gadgetId: gadget.id,
			manifest: { entry: "tedix:runtime/v1", capabilities: [] },
			files: {
				"client.js": "document.body.textContent = 'Revenue summary';",
				"server.js": "export class App {}",
			},
		});
		await page.goto(
			`${server.origin}/workspace/${workspace.id}?workpiece=gadget%3A${gadget.id}&pane=workpiece`,
		);
		const header = page.locator("header[data-workspace-header]");
		const title = header
			.getByText(appName, { exact: true })
			.filter({ visible: true });
		await title.waitFor();
		await page.evaluate(() => document.fonts.ready);
		assert(
			await title.evaluate((node) => {
				const range = document.createRange();
				range.selectNodeContents(node);
				const text = range.getBoundingClientRect();
				const title = node.getBoundingClientRect();
				return (
					text.width > 0 &&
					text.left >= title.left - 1 &&
					text.right <= Math.min(title.right + 1, innerWidth)
				);
			}),
			"The full dashboard name fits in the phone header",
		);

		await page
			.locator(".canvas-workpiece-actions .canvas-document-actions")
			.waitFor();
		const share = page.locator("[data-share-button]:visible");
		assert.equal(await share.count(), 1);
		await share.tap();
		const scopes = page.getByRole("group", { name: "What to share" });
		await scopes
			.getByRole("button", { name: "Workspace", pressed: true })
			.waitFor();
		await scopes.getByRole("button", { name: "This app" }).tap();
		const dialog = page.getByRole("dialog", { name: "Share this app" });
		await dialog.waitFor();
		await page.keyboard.press("Escape");
		await dialog.waitFor({ state: "hidden" });

		const actions = header.getByRole("button", { name: "Workspace actions" });
		await actions.tap();
		await page.getByRole("menuitem", { name: "Activity and approvals" }).tap();
		await page
			.getByRole("heading", { name: "Activity and approvals" })
			.waitFor();
		await page.keyboard.press("Escape");
		await actions.tap();
		await page.getByRole("menuitem", { name: "Search", exact: true }).tap();
		await page.getByRole("dialog", { name: "Quick search" }).waitFor();
		console.log(
			"PASS at 390 px: full app title, one Share with both scopes, and workspace actions in the menu",
		);
	} finally {
		await browser.close();
	}
} finally {
	await server.stop();
}
