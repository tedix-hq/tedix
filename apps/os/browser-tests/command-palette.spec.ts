import assert from "node:assert/strict";
import { chromium, type Browser } from "playwright";
import { startFixtureServer } from "./fixture-server";

const server = await startFixtureServer("/", { shared: false });
const origin = server.origin;
let browser: Browser | undefined;
try {
	browser = await chromium.launch({ headless: true });
	const page = await browser.newPage();

	// Focus mode: Meta+K then Escape closes Quick search without exiting Focus
	// mode and restores focus to a visible Focus-mode control, not document.body.
	await page.setViewportSize({ width: 1280, height: 800 });
	await page.goto(
		`${origin}/workspace/00000030-0000-4000-8000-000000000001?workpiece=gadget%3A00000031-0000-4000-8000-00000000000a&pane=workpiece&focus=true`,
	);
	const focusSurface = page.locator(
		'.canvas-surface[data-canvas-focus="true"]',
	);
	await focusSurface.waitFor();
	const exitFocusButton = page.getByRole("button", { name: "Exit focus" });
	await exitFocusButton.waitFor({ state: "visible" });

	await page.keyboard.press("ControlOrMeta+k");
	const paletteDialog = page.getByRole("dialog", { name: "Quick search" });
	await paletteDialog.waitFor({ state: "visible" });
	await page.keyboard.press("Escape");
	await paletteDialog.waitFor({ state: "hidden" });

	assert.equal(
		await focusSurface.count(),
		1,
		"First Escape keeps Focus mode active",
	);
	const restoredFocus = await page.evaluate(() => {
		const active = document.activeElement;
		const stageContent = document.querySelector(".canvas-stage-content");
		const rect =
			active instanceof HTMLElement ? active.getBoundingClientRect() : null;
		return {
			isBody:
				active === document.body ||
				active === document.documentElement ||
				active === null,
			tag: active?.tagName ?? null,
			ariaLabel: active?.getAttribute("aria-label") ?? null,
			insideStageContent:
				active instanceof Node && Boolean(stageContent?.contains(active)),
			visible: Boolean(rect && rect.width > 0 && rect.height > 0),
		};
	});
	assert.equal(
		restoredFocus.isBody,
		false,
		"Focus must not drop to document.body",
	);
	assert.equal(
		restoredFocus.insideStageContent,
		true,
		"Focus must return inside visible Focus-mode workspace content",
	);
	assert.equal(
		restoredFocus.visible,
		true,
		"Restored focus target must be visible in Focus mode",
	);
	console.log(
		`Focus mode Escape restored focus to visible control (${restoredFocus.tag}:${restoredFocus.ariaLabel})`,
	);

	const createWorkspace = async (name: string) => {
		const response = await page.request.post(
			`${origin}/api/rpc/osWorkspaces/workspaces/create`,
			{
				data: { json: { name } },
			},
		);
		assert.equal(response.status(), 200);
		return (await response.json()).json.workspace;
	};
	// Put the target beyond both the palette page and the API's maximum page size.
	for (let i = 0; i < 205; i++) {
		await createWorkspace(`AA Workspace ${String(i).padStart(3, "0")}`);
	}
	const target = await createWorkspace("Tedix Books Reference");
	const first = await page.request.post(
		`${origin}/api/rpc/osWorkspaces/workspaces/list`,
		{
			data: { json: { status: "active", limit: 200 } },
		},
	);
	const firstPage = (await first.json()).json;
	assert(firstPage.truncated);
	assert(!firstPage.items.some((row: { id: string }) => row.id === target.id));
	await page.goto(origin);
	await page.getByText("Quick search…", { exact: true }).click();
	const input = page.getByPlaceholder(
		"Search pages, workspaces, documents, apps, skills…",
	);
	for (const query of ["book", "BOOKS reference", "tedix", "reference"]) {
		await input.fill(query);
		await page.getByText(target.name, { exact: true }).waitFor();
		console.log(
			`${query} finds ${target.name} beyond the first 200 workspaces`,
		);
	}
	await input.fill("book");
	assert.equal(
		await page
			.getByRole("option", { name: target.name })
			.locator("mark")
			.first()
			.textContent(),
		"Book",
	);
	console.log("The matched part of a result is highlighted");

	// Outside a workspace a new file asks where it goes.
	await input.fill("new sheet");
	await page.getByRole("option", { name: /New sheet/ }).click();
	const sheetDialog = page.getByRole("dialog", { name: "New Sheet" });
	await sheetDialog.getByLabel("Workspace").first().waitFor();
	await page.keyboard.press("Escape");
	await sheetDialog.waitFor({ state: "hidden" });
	console.log("New sheet asks for a workspace outside one");

	await page.getByText("Quick search…", { exact: true }).click();
	await input.fill("new workspace");
	await page.getByRole("option", { name: /New workspace/ }).click();
	const workspaceDialog = page.getByRole("dialog", {
		name: "Create workspace",
	});
	await workspaceDialog.waitFor();
	await page.keyboard.press("Escape");
	await workspaceDialog.waitFor({ state: "hidden" });
	console.log("New workspace opens the create dialog");

	await page.getByText("Quick search…", { exact: true }).click();
	await input.fill("reference");
	await page.getByText(target.name, { exact: true }).click();
	await page.waitForURL(`**/workspace/${target.id}`);
	console.log("Selected workspace opens its Canvas");

	// Before anything is typed the workspace opened last comes first.
	const preferences = (
		await (
			await page.request.post(
				`${origin}/api/rpc/osWorkspaces/workspacePreferences/list`,
				{ data: { json: {} } },
			)
		).json()
	).json.items as { workspaceId: string; lastOpenedAt: string | null }[];
	const latest = preferences
		.filter((row) => row.lastOpenedAt)
		.sort((a, b) => b.lastOpenedAt!.localeCompare(a.lastOpenedAt!))[0];
	assert(latest, "The sample data has a workspace that was opened");
	await page.goto(origin);
	await page.getByText("Quick search…", { exact: true }).click();
	await page.getByText("Recent workspaces", { exact: true }).waitFor();
	await page.getByRole("option").first().click();
	await page.waitForURL(`**/workspace/${latest.workspaceId}*`);
	await page.getByLabel("Search workspace", { exact: true }).first().waitFor();
	console.log("The workspace opened last leads the empty palette");

	// Inside a workspace a new file is created there without asking where.
	await page.keyboard.press("ControlOrMeta+k");
	await paletteDialog.getByRole("combobox").fill("> new doc");
	await page.getByRole("option", { name: /in this workspace/ }).click();
	const docDialog = page.getByRole("dialog", { name: "New Doc" });
	await docDialog.waitFor();
	assert.equal(await docDialog.getByLabel("Workspace").count(), 0);
	await docDialog.getByPlaceholder("Untitled document").fill("Palette notes");
	await docDialog.getByRole("button", { name: "Create Doc" }).click();
	await page.waitForURL(
		(url) =>
			url.pathname === `/workspace/${latest.workspaceId}` &&
			(url.searchParams.get("workpiece") ?? "").startsWith("gadget:"),
	);
	await docDialog.waitFor({ state: "hidden" });
	console.log("New doc creates the document in the workspace on screen");

	const searchWorkspace = await createWorkspace("00 Quick Open sample");
	const createOutput = async (title: string) => {
		const response = await page.request.post(
			`${origin}/api/rpc/osWorkspaces/outputs/create`,
			{
				data: {
					json: {
						workspaceId: searchWorkspace.id,
						kind: "document",
						title,
						content: { kind: "document", blocks: [] },
					},
				},
			},
		);
		assert.equal(response.status(), 200);
		return (await response.json()).json.output;
	};
	const older = await createOutput("Quarterly roadmap");
	for (let i = 0; i < 100; i++) await createOutput(`Newer notes ${i}`);
	const firstOutputs = await page.request.post(
		`${origin}/api/rpc/osWorkspaces/outputs/list`,
		{ data: { json: { workspaceId: searchWorkspace.id, limit: 100 } } },
	);
	const firstOutputPage = (await firstOutputs.json()).json;
	assert(firstOutputPage.truncated);
	assert(
		!firstOutputPage.items.some((row: { id: string }) => row.id === older.id),
	);

	await page.goto(`${origin}/workspace/${searchWorkspace.id}`);
	await page.locator("h1").filter({ hasText: searchWorkspace.name }).waitFor();
	await page.keyboard.press("ControlOrMeta+p");
	const workspaceInput = paletteDialog.getByRole("combobox");
	await workspaceInput.fill("qtr rdmp");
	await paletteDialog
		.getByRole("option", { name: /Quarterly roadmap/ })
		.click();
	await page.waitForURL(
		(url) => !!url.searchParams.get("workpiece")?.startsWith("gadget:"),
	);
	await page
		.locator("h1")
		.filter({ hasText: "Quarterly roadmap" })
		.waitFor({ state: "attached" });

	const runCommand = async (title: string) => {
		await page.keyboard.press("ControlOrMeta+p");
		await workspaceInput.fill(`> ${title}`);
		await paletteDialog
			.getByRole("option", { name: new RegExp(title, "i") })
			.click();
	};
	await runCommand("rename");
	const rename = page.getByRole("textbox", {
		name: "Rename Quarterly roadmap",
	});
	await rename.fill("Quarterly plan");
	await rename.press("Enter");
	await page
		.locator("h1")
		.filter({ hasText: "Quarterly plan" })
		.waitFor({ state: "attached" });
	await runCommand("toggle chat");
	await page.getByRole("button", { name: /^Show chat/ }).waitFor();
	await runCommand("toggle files");
	await page.getByRole("button", { name: "Show files" }).waitFor();
	await runCommand("enter focus mode");
	await focusSurface.waitFor();
	await runCommand("exit focus mode");
	await focusSurface.waitFor({ state: "hidden" });
	await runCommand("close tab");
	await page
		.locator("h1")
		.filter({ hasText: "Quarterly plan" })
		.waitFor({ state: "detached" });
	console.log("Cmd+P opens an older file and runs workspace commands");
} finally {
	await browser?.close();
	await server.stop();
}
