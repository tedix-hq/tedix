import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "playwright";
import { startFixtureServer } from "./fixture-server";
import {
	showWorkpieceView,
	waitForWorkpieceViews,
	workpieceViewMenu,
	workpieceViewNames,
} from "./workpiece-views";

// Journey: a builder opens a runtime app in the demo Reddit workspace. A viewer
// downloads only the app's declared exports; on a phone the live app and its
// code fill the canvas, the code editor downloads what is on screen, and a chat
// draft previews in its own sandbox; on desktop accepting the draft publishes
// it, and a stale Code draft merges with a newer mainline or shows conflict
// markers that must be resolved before saving.

const workspaceId = "00000030-0000-4000-8000-000000000001";
const gadgetId = "00000031-0000-4000-8000-00000000000e";
const appPath = `/workspace/${workspaceId}?workpiece=gadget%3A${gadgetId}&pane=workpiece`;
/** While a change waits, the code is folded away behind this button. */
const showCode = (page: Page) =>
	page
		.getByRole("button", { name: "Show the app's code" })
		.click({ timeout: 3000 })
		.catch(() => {});
const evidence =
	process.env.TEDIX_SCREENSHOT_DIR ?? join(tmpdir(), "tedix-app-runtime-panel");
await mkdir(evidence, { recursive: true });

// Accepting the draft writes fixture state, so this spec owns its server.
const server = await startFixtureServer("/", { shared: false });
let browser: Browser | undefined;

async function routeTheme(page: Page, theme: "light" | "dark") {
	await page.route("**/*", async (route) => {
		const url = new URL(route.request().url());
		if (url.origin !== server.origin) return route.abort("blockedbyclient");
		if (url.pathname.endsWith("/userSettings/getPreferences")) {
			const response = await route.fetch();
			const body = await response.json();
			body.json.preferences.theme = theme;
			return route.fulfill({ response, json: body });
		}
		return route.continue();
	});
}

async function noOverflow(page: Page, label: string) {
	assert(
		await page.evaluate(
			() => document.documentElement.scrollWidth <= innerWidth + 1,
		),
		`${label}: no horizontal page overflow`,
	);
}

function appView(page: Page) {
	return page.getByRole("group", { name: "Active workpiece view" });
}

function guest(page: Page, title: string) {
	return page.frameLocator(`iframe[title="${title}"]`).frameLocator("iframe");
}

try {
	browser = await chromium.launch({ headless: true });
	// A view-only person exports only the formats the app declares.
	{
		const context = await browser.newContext();
		const page = await context.newPage();
		const sampleName = "Summary";
		const rpc = async (method: string, input: unknown) => {
			const response = await page.request.post(
				`${server.origin}/api/rpc/${method}`,
				{ data: { json: input } },
			);
			assert(response.ok(), `${method}: ${await response.text()}`);
			return (await response.json()).json;
		};
		const { gadget } = await rpc("osWorkspaces/gadgets/create", {
			workspaceId,
			name: sampleName,
		});
		await rpc("osWorkspaces/gadgets/revise", {
			workspaceId,
			gadgetId: gadget.id,
			manifest: {
				entry: "tedix:runtime/v1",
				config: {
					version: 1,
					exports: [
						{ name: "CSV", mimeType: "text/csv", handler: "csv" },
						{
							name: "Markdown",
							mimeType: "text/markdown",
							handler: "markdown",
						},
					],
				},
			},
			files: {
				"server.js": "export class App { privateData() { return 'private'; } }",
				"client.js": `
					const { role } = await tedix.call("context");
					tedix.registerExport("csv", async () => {
						try {
							const value = await tedix.call("app.call", { method: "privateData" });
							return "access\\n" + value;
						} catch (error) {
							return "access\\n" + error.code;
						}
					});
					tedix.registerExport("markdown", () => "# Summary for " + role);
					tedix.registerExport("extra", () => "Undeclared");
					document.getElementById("app").textContent = role;
				`,
			},
			expectedRevision: 0,
		});
		await page.route("**/osCollaborators/open", (route) =>
			route.fulfill({
				status: 403,
				json: {
					defined: false,
					code: "FORBIDDEN",
					status: 403,
					message: "The app is view only.",
				},
			}),
		);
		await page.goto(
			`${server.origin}/workspace/${workspaceId}?workpiece=gadget%3A${gadget.id}&pane=workpiece`,
			{ waitUntil: "domcontentloaded" },
		);
		await waitForWorkpieceViews(page);
		const sampleFrame = guest(page, sampleName);
		try {
			await sampleFrame.getByText("viewer", { exact: true }).waitFor();
		} catch (error) {
			const guestBody = await page
				.frames()
				.find((frame) =>
					frame.parentFrame()?.url().includes("/sandbox_proxy.html"),
				)
				?.locator("body")
				.textContent({ timeout: 1000 })
				.catch(() => null);
			throw new Error(
				`The sample app did not open as a viewer. Frame text: ${guestBody ?? "unavailable"}. Page text: ${(await page.locator("body").innerText()).slice(-1500)}`,
				{ cause: error },
			);
		}
		const menu = page.getByRole("button", { name: "Export", exact: true });
		for (const [label, filename, content] of [
			["CSV", "Summary.csv", "access\nnot_permitted"],
			["Markdown", "Summary.md", "# Summary for viewer"],
		] as const) {
			await menu.click();
			const items = page.getByRole("menu").getByRole("menuitem");
			await items.first().waitFor();
			assert.deepEqual(await items.allTextContents(), ["CSV", "Markdown"]);
			const [download] = await Promise.all([
				page.waitForEvent("download"),
				page.getByRole("menuitem", { name: label, exact: true }).click(),
			]);
			assert.equal(download.suggestedFilename(), filename);
			assert.equal(await Bun.file((await download.path())!).text(), content);
		}
		await context.close();
	}
	// Phone: the live app, its code and a previewed chat draft.
	{
		const width = 375;
		const theme = "dark";
		const label = `${width}/${theme}`;
		const context = await browser.newContext({
			viewport: { width, height: 812 },
			colorScheme: theme,
			reducedMotion: "reduce",
		});
		const page = await context.newPage();
		page.setDefaultNavigationTimeout(120_000);
		await routeTheme(page, theme);
		await page.goto(`${server.origin}${appPath}`, {
			waitUntil: "domcontentloaded",
		});

		// The live app opens directly, beside its Code and History views.
		await waitForWorkpieceViews(page);
		assert.equal(
			await page.locator("html").getAttribute("data-mode"),
			theme,
			`${label}: theme applied`,
		);
		await guest(page, "Opportunity cards")
			.getByRole("heading", { name: /opportunities for Maya/ })
			.waitFor();
		assert.equal(
			await page.getByRole("button", { name: "Export", exact: true }).count(),
			0,
		);
		// The open draft is counted on the Code view and announced in the
		// app; a phone's view menu shows the count while Code is not open.
		assert.equal(
			await workpieceViewMenu(page).getAttribute("aria-label"),
			"View: App, 1 draft in Code",
			`${label}: the view menu counts the open draft`,
		);
		assert(
			(await workpieceViewNames(page)).includes("Code 1"),
			`${label}: the Code view counts the open draft`,
		);
		const banner = page.locator("[data-canvas-drafts-banner]");
		assert.match(
			await banner.innerText(),
			/1 change is waiting for your review/,
			`${label}: the app view says a change is waiting`,
		);
		await noOverflow(page, `${label} app`);
		// No card around the app: its frame spans the canvas column edge to
		// edge, as on the guest page.
		const edges = await page.evaluate(() => {
			const column = document
				.querySelector(".canvas-document-shell")!
				.getBoundingClientRect();
			const frame = document
				.querySelector('iframe[title="Opportunity cards"]')!
				.getBoundingClientRect();
			return [column.left, column.right, frame.left, frame.right];
		});
		assert(
			Math.abs(edges[0]! - edges[2]!) <= 1 &&
				Math.abs(edges[1]! - edges[3]!) <= 1,
			`${label}: the app frame fills the canvas column (${edges})`,
		);
		await page.screenshot({ path: `${evidence}/${width}-${theme}-app.png` });

		// Edit: builders can edit the revision files into a draft.
		await showWorkpieceView(page, /^Code/);
		await showCode(page);
		const files = page.getByRole("complementary", { name: "Code files" });
		await files.getByRole("button", { name: "client.js", exact: true }).click();
		const viewer = page.locator("[data-canvas-app-code-file]");
		// A real code editor: numbered, foldable lines with coloured syntax.
		const code = viewer.getByRole("textbox", { name: "Edit client.js" });
		await code.waitFor();
		assert.match(
			await code.innerText(),
			/Opportunity cards/,
			`${label}: client.js is shown`,
		);
		await viewer.locator(".cm-lineNumbers").waitFor();
		await viewer.locator(".cm-foldGutter").waitFor();
		await code.locator(".cm-line span[class]").first().waitFor();
		await noOverflow(page, `${label} code`);
		// No card around the code: the file list and the open file reach the
		// canvas column's edges.
		const codeEdges = await page.evaluate(() => {
			const box = (selector: string) =>
				document.querySelector(selector)!.getBoundingClientRect();
			const column = box(".canvas-document-shell");
			const workbench = box("[data-canvas-code-workbench]");
			return [column.left, column.right, workbench.left, workbench.right];
		});
		assert(
			Math.abs(codeEdges[0]! - codeEdges[2]!) <= 1 &&
				Math.abs(codeEdges[1]! - codeEdges[3]!) <= 1,
			`${label}: the code fills the canvas column (${codeEdges})`,
		);
		// Each file's "…" menu downloads the text that is on screen.
		await code.focus();
		await page.keyboard.insertText("// not saved yet\n");
		await files.locator('[data-canvas-code-file-row="client.js"]').hover();
		await files.getByRole("button", { name: "More for client.js" }).click();
		const [download] = await Promise.all([
			page.waitForEvent("download"),
			page.getByRole("menuitem", { name: "Download" }).click(),
		]);
		assert.equal(download.suggestedFilename(), "client.js");
		const downloaded = await Bun.file((await download.path())!).text();
		assert(
			downloaded.startsWith("// not saved yet\n") &&
				/Opportunity cards/.test(downloaded),
			`${label}: the download is the file as shown, unsaved edits included`,
		);
		await page.screenshot({
			path: `${evidence}/${width}-${theme}-code.png`,
		});
		// The draft sits above the code in Edit: what it changes, and its own
		// preview.
		const draft = page.getByRole("group", { name: "Suggested change 1" });
		await draft.waitFor();
		await draft.getByRole("button", { name: /^See what changed/ }).click();
		await draft.locator('[data-app-draft-file="client.js"]').waitFor();
		assert.equal(
			await draft.locator('[data-app-draft-file="server.js"]').count(),
			0,
			`${label}: unchanged files are left out`,
		);
		await draft.getByRole("button", { name: "Preview" }).click();
		await guest(page, "Opportunity cards · Suggested change 1")
			.getByRole("heading", { name: /reviewed · Maya/ })
			.waitFor();
		await noOverflow(page, `${label} drafts`);
		await page.screenshot({
			path: `${evidence}/${width}-${theme}-drafts.png`,
			fullPage: true,
		});
		await context.close();
	}

	// Accepting the draft makes it the live app and clears the Code tab's count.
	{
		const context = await browser.newContext({
			viewport: { width: 1280, height: 800 },
			reducedMotion: "reduce",
		});
		const page = await context.newPage();
		page.setDefaultNavigationTimeout(120_000);
		await routeTheme(page, "light");
		await page.goto(`${server.origin}${appPath}`, {
			waitUntil: "domcontentloaded",
		});
		const tabs = appView(page);
		await guest(page, "Opportunity cards")
			.getByRole("heading", { name: /opportunities for Maya/ })
			.waitFor();
		await tabs.getByRole("button", { name: /^Code/ }).click();
		const draft = page.getByRole("group", { name: "Suggested change 1" });
		await draft.getByRole("button", { name: "Accept and publish" }).click();
		await draft.waitFor({ state: "detached" });
		// The Code tab drops its count once nothing waits there.
		await tabs.getByRole("button", { name: "Code", exact: true }).waitFor();
		await guest(page, "Opportunity cards")
			.getByRole("heading", { name: /reviewed · Maya/ })
			.waitFor();
		await page.screenshot({ path: `${evidence}/1280-light-accepted.png` });
		await context.close();
	}
	// Code saves a proposal. Move mainline independently, then resolve the stale draft.
	{
		const context = await browser.newContext({
			viewport: { width: 1280, height: 900 },
		});
		const page = await context.newPage();
		page.setDefaultNavigationTimeout(120_000);
		await routeTheme(page, "light");
		const rpc = async (method: string, input: unknown) => {
			const response = await page.request.post(
				`${server.origin}/api/rpc/${method}`,
				{ data: { json: input } },
			);
			assert(response.ok(), `${method}: ${await response.text()}`);
			return (await response.json()).json;
		};
		await page.goto(`${server.origin}${appPath}`, {
			waitUntil: "domcontentloaded",
		});
		const tabs = appView(page);
		await tabs.getByRole("button", { name: /^Code/ }).click();
		await showCode(page);
		await page
			.getByRole("complementary", { name: "Code files" })
			.getByRole("button", { name: "client.js", exact: true })
			.click();
		const editor = page.getByRole("textbox", { name: "Edit client.js" });
		await editor.waitFor();
		const original: string = (
			await rpc("osWorkspaces/gadgets/getCode", { workspaceId, gadgetId })
		).code.files["client.js"];
		await editor.fill(original + "\n// draft change\n");
		await page.getByRole("button", { name: "Save as draft" }).click();
		const draft = page.getByRole("group", { name: "Suggested change 1" });
		await draft.waitFor();
		const current = await rpc("osWorkspaces/gadgets/get", {
			workspaceId,
			gadgetId,
		});
		const code = await rpc("osWorkspaces/gadgets/getCode", {
			workspaceId,
			gadgetId,
		});
		assert.equal(
			code.code.files["client.js"],
			original,
			"Code save leaves mainline unchanged",
		);
		// An independent server-file change merges cleanly with the client's edit.
		await rpc("osWorkspaces/gadgets/revise", {
			workspaceId,
			gadgetId,
			manifest: current.currentRevision.manifest,
			files: {
				...code.code.files,
				"server.js": code.code.files["server.js"] + "\n// mainline change\n",
			},
			expectedRevision: current.currentRevision.revision,
		});
		await page.reload({ waitUntil: "domcontentloaded" });
		await appView(page).getByRole("button", { name: /^Code/ }).click();
		await draft.getByRole("button", { name: "Update to latest" }).click();
		await draft
			.getByText("Changes combined cleanly.", { exact: false })
			.waitFor();
		await draft.getByRole("button", { name: "Save as draft" }).click();
		await draft
			.getByRole("button", { name: "Accept and publish", exact: true })
			.waitFor({ state: "visible" });
		await draft
			.getByRole("button", { name: "Accept and publish", exact: true })
			.click();
		await appView(page)
			.getByRole("button", { name: "Code", exact: true })
			.waitFor();
		const combined = await rpc("osWorkspaces/gadgets/getCode", {
			workspaceId,
			gadgetId,
		});
		assert.match(combined.code.files["client.js"], /draft change/);
		assert.match(combined.code.files["server.js"], /mainline change/);
		// A second Code draft and a mainline edit to the same line show markers.
		await appView(page).getByRole("button", { name: /^Code/ }).click();
		await page
			.getByRole("complementary", { name: "Code files" })
			.getByRole("button", { name: "client.js", exact: true })
			.click();
		await editor.fill(
			combined.code.files["client.js"].replace(
				"// draft change",
				"// draft conflict",
			),
		);
		await page.getByRole("button", { name: "Save as draft" }).click();
		await draft.waitFor();
		const latest = await rpc("osWorkspaces/gadgets/get", {
			workspaceId,
			gadgetId,
		});
		await rpc("osWorkspaces/gadgets/revise", {
			workspaceId,
			gadgetId,
			manifest: latest.currentRevision.manifest,
			files: {
				...combined.code.files,
				"client.js": combined.code.files["client.js"].replace(
					"// draft change",
					"// main conflict",
				),
			},
			expectedRevision: latest.currentRevision.revision,
		});
		await page.reload({ waitUntil: "domcontentloaded" });
		await appView(page).getByRole("button", { name: /^Code/ }).click();
		await draft.getByRole("button", { name: "Update to latest" }).click();
		await draft.getByRole("button", { name: "client.js", exact: true }).click();
		const conflict = draft.getByRole("textbox", { name: "Edit client.js" });
		assert.match(await conflict.inputValue(), /<<<<<<< Draft/);
		await draft.getByRole("button", { name: "Save as draft" }).click();
		await draft
			.getByText("Resolve all conflict markers before saving.", { exact: true })
			.waitFor();
		await page.screenshot({
			path: `${evidence}/1280-light-conflicts.png`,
			fullPage: true,
		});
		await conflict.fill(
			combined.code.files["client.js"].replace(
				"// draft change",
				"// resolved conflict",
			),
		);
		await draft.getByRole("button", { name: "Save as draft" }).click();
		await draft
			.getByRole("button", { name: "Accept and publish", exact: true })
			.click();
		await appView(page)
			.getByRole("button", { name: "Code", exact: true })
			.waitFor();
		const resolved = await rpc("osWorkspaces/gadgets/getCode", {
			workspaceId,
			gadgetId,
		});
		assert.match(resolved.code.files["client.js"], /resolved conflict/);
		await context.close();
	}
	console.log(
		`Runtime app panel preview, acceptance and draft conflict resolution passed; screenshots in ${evidence}`,
	);
} finally {
	await browser?.close();
	await server.stop();
}
