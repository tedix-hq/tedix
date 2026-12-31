import assert from "node:assert/strict";
import { chromium } from "playwright";
import { startFixtureServer } from "./fixture-server";

const appName = "Revenue Dashboard";
const workspaceName = "Revenue Operations";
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
			{ name: workspaceName, visibility: "private" },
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
		const workspacePath = `/workspace/${workspace.id}`;
		const workspaceUrl = `${server.origin}${workspacePath}`;
		await page.goto(workspaceUrl);
		const openFromFiles = async () => {
			await page
				.getByLabel("Workspace pane")
				.getByText("Files", { exact: true })
				.tap();
			await page
				.locator("#workspace-outputs-panel")
				.getByText(appName, { exact: true })
				.tap();
		};
		await openFromFiles();
		const header = page.locator("header[data-workspace-header]");
		const back = header.getByRole("link", { name: `Back to ${workspaceName}` });
		await back.getByText(workspaceName, { exact: true }).waitFor();
		assert.equal(await back.getAttribute("href"), workspacePath);
		assert.equal(
			await header.getByRole("link", { name: "All workspaces" }).count(),
			0,
		);
		await back.tap();
		await page.waitForURL(workspaceUrl);
		await back.waitFor({ state: "hidden" });
		await openFromFiles();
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
		const shareApp = page.getByRole("button", {
			name: "Share this app",
			exact: true,
		});
		const appDialog = page.getByRole("dialog", { name: "Share this app" });
		const workspaceDialog = page.getByRole("dialog", {
			name: "Share workspace",
		});
		const actions = header.getByRole("button", { name: "Workspace actions" });

		await shareApp.tap();
		await appDialog.locator("[data-share-open-item]").waitFor();
		await appDialog.getByRole("button", { name: "Close", exact: true }).tap();
		await appDialog.waitFor({ state: "hidden" });

		await actions.tap();
		await page
			.getByRole("menuitem", { name: "Share workspace", exact: true })
			.tap();
		await workspaceDialog.waitFor();
		assert.equal(
			await workspaceDialog.locator("[data-share-open-item]").count(),
			0,
		);
		await workspaceDialog
			.getByRole("button", { name: "Close", exact: true })
			.tap();
		await workspaceDialog.waitFor({ state: "hidden" });

		await actions.tap();
		const approvals = page.getByRole("menuitem", {
			name: "Activity and approvals",
		});
		await approvals.waitFor();
		assert.equal(
			await page.getByRole("menuitem", { name: "Open workspace" }).count(),
			0,
		);
		await approvals.tap();
		await page
			.getByRole("heading", { name: "Activity and approvals" })
			.waitFor();
		await page.keyboard.press("Escape");
		await actions.tap();
		await page.getByRole("menuitem", { name: "Search", exact: true }).tap();
		await page.getByRole("dialog", { name: "Quick search" }).waitFor();
		console.log(
			"PASS at 390 px: opened from Files, returned to the named workspace, and checked title, Share and workspace actions",
		);
		await page.setViewportSize({ width: 1440, height: 900 });
		await page.goto(
			`${workspaceUrl}?workpiece=gadget%3A${gadget.id}&pane=workpiece`,
		);
		await title.waitFor();
		await header
			.getByRole("button", { name: "Share workspace", exact: true })
			.click();
		await workspaceDialog.waitFor();
		await workspaceDialog
			.getByRole("button", { name: "Close", exact: true })
			.click();
		await workspaceDialog.waitFor({ state: "hidden" });
		await shareApp.click();
		await appDialog.locator("[data-share-open-item]").waitFor();
		await appDialog.getByRole("button", { name: "Close", exact: true }).click();
		await appDialog.waitFor({ state: "hidden" });
		const parent = header.getByRole("link", {
			name: workspaceName,
			exact: true,
		});
		await parent.waitFor();
		assert.equal(await parent.getAttribute("href"), workspacePath);
		await parent.click();
		await page.waitForURL(workspaceUrl);
		console.log(
			"PASS at 1440 px: both sharing scopes and the workspace breadcrumb",
		);

		const otherWorkspaceName = "Launch Planning";
		const { workspace: otherWorkspace } = await rpc<{
			workspace: { id: string };
		}>("workspaces/create", {
			name: otherWorkspaceName,
			visibility: "private",
		});
		const titleToFind = "Launch notes";
		const createNotes = async (workspaceId: string) =>
			rpc<{ output: { id: string } }>("outputs/create", {
				workspaceId,
				kind: "document",
				title: titleToFind,
				content: {
					kind: "document",
					blocks: [{ type: "paragraph", text: "Launch notes for our team." }],
				},
			});
		await createNotes(workspace.id);
		const { output: otherNotes } = await createNotes(otherWorkspace.id);

		await page.setViewportSize({ width: 375, height: 844 });
		await page.goto(`${workspaceUrl}?pane=chat`);
		const pane = page.getByLabel("Workspace pane");
		const searchButton = page.getByRole("button", {
			name: "Search",
			exact: true,
		});
		const searchDialog = page.getByRole("dialog", { name: "Quick search" });
		const searchInput = searchDialog.getByRole("combobox", {
			name: "Search OS pages and resources",
		});
		const otherResult = searchDialog.getByRole("option", {
			name: /Launch notes.*Launch Planning/,
		});
		for (const tab of ["Chat", "Files"]) {
			await pane.getByText(tab, { exact: true }).tap();
			await page.waitForURL(
				(url) => url.searchParams.get("pane") === tab.toLowerCase(),
			);
			const currentUrl = page.url();
			const trigger = await searchButton.elementHandle();
			assert(trigger);
			await searchButton.tap();
			await searchInput.fill(titleToFind);
			await searchDialog
				.getByRole("option", { name: /Launch notes.*Revenue Operations/ })
				.waitFor();
			await otherResult.waitFor();
			assert.equal(page.url(), currentUrl);

			// A touch keyboard can still be dismissing when the dialog closes.
			await page.evaluate(() =>
				document.documentElement.setAttribute("data-touch-keyboard", ""),
			);
			await searchDialog
				.getByRole("button", { name: "Close", exact: true })
				.tap();
			await searchDialog.waitFor({ state: "hidden" });
			await page.waitForFunction(
				(button) => document.activeElement === button,
				trigger,
			);
			await trigger.dispose();
			await page.evaluate(() =>
				document.documentElement.removeAttribute("data-touch-keyboard"),
			);
			assert.equal(page.url(), currentUrl);
		}
		await searchButton.tap();
		await searchInput.fill(titleToFind);
		await otherResult.tap();
		await page.waitForURL(
			(url) =>
				url.pathname === `/workspace/${otherWorkspace.id}` &&
				url.searchParams.get("workpiece") === `output:${otherNotes.id}`,
		);
		await header
			.getByText(titleToFind, { exact: true })
			.filter({ visible: true })
			.waitFor();
		console.log(
			"PASS at 375 px: Quick search from Chat and Files, both workspace names, cancel focus, and selected file destination",
		);
	} finally {
		await browser.close();
	}
} finally {
	await server.stop();
}
