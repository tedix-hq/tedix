import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "playwright";
import { startFixtureServer } from "./fixture-server";

// The workspace Files panel: a right-side list on desktop, folded by the top
// bar's one toggle; phones reach the library from the bottom switcher.
const workspacePath = "/workspace/00000030-0000-4000-8000-000000000002";
const evidence =
	process.env.TEDIX_SCREENSHOT_DIR ??
	join(tmpdir(), "tedix-workspace-outputs-panel");
await mkdir(evidence, { recursive: true });

const server = await startFixtureServer("/");
let browser: Browser | undefined;

async function routeFixture(page: Page, theme: "light" | "dark") {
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

// Connected sources as the overview shows them: one per kind of origin.
const source = (
	n: number,
	providerId: string,
	resourceType: string,
	name: string,
	providerResourceId = `source-${n}`,
) => ({
	id: `00000099-0000-4000-8000-${String(n).padStart(12, "0")}`,
	organizationId: "0000000a-0000-4000-8000-000000000001",
	workspaceId: workspacePath.split("/").pop(),
	slot: null,
	providerId,
	connectionScope: n === 2 ? "user" : "tenant",
	personalOwnerUserId: null,
	connectionInstanceId: null,
	providerAccess: null,
	requiredScopes: [],
	resourceType,
	providerResourceId,
	name,
	metadata: {},
	status: "active",
	createdByKind: "user",
	createdById: "dev-operator",
	createdAt: "2026-10-16T09:00:00.000Z",
	updatedAt: "2026-10-16T09:00:00.000Z",
	removedAt: null,
});
const sources = [
	source(
		1,
		"firecrawl",
		"research_account",
		"Firecrawl · Northwind research account",
	),
	source(
		2,
		"notion",
		"page",
		"Initial results · Alignment meeting · 16 October 2026",
		"0f8fad5b-d9cb-469f-a165-70867728950e",
	),
	source(3, "tedix", "output", "Opportunities sheet"),
	source(
		4,
		"google_sheets",
		"spreadsheet",
		"Opportunity insights · Google Sheet",
		"1AbCdEfGhIjKlMnOpQrStUvWxYz",
	),
	source(
		5,
		"notion",
		"page",
		"Opportunity rules and learnings with a much longer title that has to wrap",
	),
];

async function routeSources(page: Page, items: unknown[]) {
	await page.route("**/osWorkspaces/resources/list*", async (route) => {
		const response = await route.fetch();
		const body = await response.json();
		body.json.items = items;
		return route.fulfill({ response, json: body });
	});
}

/** The overview's Connected sources: full-width cards, nothing scrolls sideways. */
async function checkSources(page: Page, label: string, columns: number) {
	const section = page.getByRole("region", { name: "Connected sources" });
	const cards = section.locator("[data-workspace-source]");
	await cards.first().waitFor();
	assert.equal(await cards.count(), sources.length, `${label}: one card each`);
	const files = page.locator(".canvas-resource-outputs");
	const [sectionBox, filesBox] = await Promise.all([
		section.boundingBox(),
		files.boundingBox(),
	]);
	assert(sectionBox && filesBox, `${label}: sections have boxes`);
	assert(
		Math.abs(sectionBox.width - filesBox.width) <= 1 &&
			Math.abs(sectionBox.x - filesBox.x) <= 1,
		`${label}: sources span the same width as Files`,
	);
	const lefts = new Set(
		await cards.evaluateAll((nodes) =>
			nodes.map((node) => Math.round(node.getBoundingClientRect().left)),
		),
	);
	assert.equal(lefts.size, columns, `${label}: ${columns} card columns`);
	for (const name of ["Account", "Page", "Output", "Spreadsheet"]) {
		assert(
			(await section.getByText(name, { exact: true }).count()) > 0,
			`${label}: ${name} chip`,
		);
	}
	assert.equal(
		(await section.getByRole("button", { name: /^Open / }).count()) +
			(await section.getByRole("link", { name: /^Open / }).count()),
		sources.length,
		`${label}: every card has Open`,
	);
	await noOverflow(page, label);
	await section.scrollIntoViewIfNeeded();
	await page.screenshot({
		path: `${evidence}/${label.replaceAll("/", "-")}-sources.png`,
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

try {
	browser = await chromium.launch({ headless: true });
	// Desktop: the panel sits on the right edge of the workbench.
	{
		const theme = "light";
		const label = `1280/${theme}`;
		const context = await browser.newContext({
			viewport: { width: 1280, height: 800 },
			colorScheme: theme,
			reducedMotion: "reduce",
		});
		const page = await context.newPage();
		await routeFixture(page, theme);
		await page.goto(`${server.origin}${workspacePath}`);
		const panel = page.getByRole("complementary", {
			name: "Workspace files",
		});
		await panel.waitFor();
		// Each row also has an "Actions for …" menu button; count the rows.
		const rows = panel
			.getByRole("list", { name: "Files" })
			.locator("button.workspace-outputs-row");
		await rows.first().waitFor();
		await page.evaluate(() => document.fonts.ready);
		assert.equal(
			await page.locator("html").getAttribute("data-mode"),
			theme,
			`${label}: theme applied`,
		);
		const box = await panel.boundingBox();
		assert(box, `${label}: panel has a box`);
		assert(
			Math.abs(box.x + box.width - 1280) <= 1,
			`${label}: panel is on the right edge`,
		);
		assert(Math.abs(box.width - 240) <= 1, `${label}: expanded width`);
		const rowCount = await rows.count();
		assert(rowCount > 0, `${label}: lists outputs`);
		assert.equal(
			await panel.locator("[data-output-kind]").count(),
			rowCount,
			`${label}: every row has a type icon`,
		);
		await page.screenshot({
			path: `${evidence}/${label.replace("/", "-")}-expanded.png`,
		});

		// Opening a row puts it in the stage beside the chat.
		const target = rows.nth(rowCount - 1);
		await target.click();
		await page.waitForFunction(() =>
			new URLSearchParams(location.search).get("workpiece"),
		);
		await page
			.locator('ul[aria-label="Files"] [aria-current="true"]')
			.waitFor();
		const chatPane = page.getByRole("complementary", {
			name: "Workspace chat",
		});
		assert(
			await chatPane.isVisible(),
			`${label}: chat stays beside the opened output`,
		);

		// Chat toggle beside Files: keyboard Hide chat reclaims space and keeps
		// the selected output visible; Show chat restores the unsent draft.
		const panesToolbar = page.getByRole("toolbar", { name: "Workspace panes" });
		const controlsToolbar = page.getByRole("toolbar", {
			name: "Workspace controls",
		});
		const hideChat = panesToolbar.getByRole("button", { name: "Hide chat" });
		const hideFiles = panesToolbar.getByRole("button", { name: "Hide files" });
		await hideChat.waitFor();
		assert.equal(
			await hideChat.getAttribute("aria-expanded"),
			"true",
			`${label}: Hide chat starts expanded`,
		);
		for (const toolbar of [panesToolbar, controlsToolbar]) {
			const buttons = await toolbar.getByRole("button").all();
			assert(buttons.length >= 2, `${label}: toolbar has grouped controls`);
			for (const button of buttons) {
				const box = await button.boundingBox();
				const iconOnly =
					(await button.getAttribute("data-icon-only")) === "true";
				assert(
					box &&
						Math.abs(box.height - 32) <= 1 &&
						(!iconOnly || Math.abs(box.width - 32) <= 1),
					`${label}: toolbar control size matches 32px (${box?.width}x${box?.height}, iconOnly=${iconOnly})`,
				);
			}
		}
		await hideChat.focus();
		await page.keyboard.press("ArrowRight");
		assert.equal(
			await hideFiles.evaluate((el) => el === document.activeElement),
			true,
			`${label}: ArrowRight moves focus across Workspace panes toolbar`,
		);
		await page.keyboard.press("ArrowLeft");
		assert.equal(
			await hideChat.evaluate((el) => el === document.activeElement),
			true,
			`${label}: ArrowLeft returns focus in Workspace panes toolbar`,
		);
		const shareButton = controlsToolbar.getByRole("button", { name: "Share" });
		const actionsButton = controlsToolbar.getByRole("button", {
			name: "Workspace actions",
		});
		await shareButton.focus();
		await page.keyboard.press("ArrowRight");
		assert.equal(
			await actionsButton.evaluate((el) => el === document.activeElement),
			true,
			`${label}: ArrowRight moves focus across Workspace controls toolbar`,
		);
		await page.keyboard.press("ArrowLeft");
		assert.equal(
			await shareButton.evaluate((el) => el === document.activeElement),
			true,
			`${label}: ArrowLeft returns focus in Workspace controls toolbar`,
		);
		const composer = chatPane.locator("textarea").first();
		await composer.waitFor();
		await composer.fill("Unsent workspace draft");
		const stage = page.locator(".canvas-stage");
		const stageBoxBefore = await stage.boundingBox();
		assert(stageBoxBefore, `${label}: stage has a box before hiding chat`);

		await hideChat.focus();
		await page.keyboard.press("Enter");
		const showChat = panesToolbar.getByRole("button", { name: "Show chat" });
		await showChat.waitFor();
		assert.equal(
			await showChat.getAttribute("aria-expanded"),
			"false",
			`${label}: Show chat reports collapsed`,
		);
		assert.equal(
			await chatPane.isVisible(),
			false,
			`${label}: chat pane is hidden`,
		);
		const stageBoxAfter = await stage.boundingBox();
		assert(stageBoxAfter, `${label}: stage stays visible while chat is hidden`);
		assert(
			stageBoxAfter.width > stageBoxBefore.width + 200,
			`${label}: hiding chat reclaims space for the open item (${stageBoxBefore.width} -> ${stageBoxAfter.width})`,
		);
		assert(
			stageBoxAfter.x <= 1,
			`${label}: open item expands to the left edge (x=${stageBoxAfter.x})`,
		);

		await showChat.focus();
		await page.keyboard.press("Space");
		await hideChat.waitFor();
		assert(
			await chatPane.isVisible(),
			`${label}: Show chat reopens the chat pane`,
		);
		assert.equal(
			await composer.inputValue(),
			"Unsent workspace draft",
			`${label}: reopening chat keeps the unsent draft`,
		);

		// One toggle, in the top bar: collapse, and the choice survives a reload.
		const toggles = page.getByRole("button", {
			name: /^(Hide|Show) files$/,
		});
		assert.equal(
			await toggles.count(),
			1,
			`${label}: exactly one Files toggle`,
		);
		assert.equal(
			await panel.getByRole("button", { name: /files/i }).count(),
			0,
			`${label}: the panel carries no toggle of its own`,
		);
		await page.getByRole("button", { name: "Hide files" }).click();
		await page.getByRole("button", { name: "Show files" }).waitFor();
		assert(
			Math.abs(((await panel.boundingBox())?.width ?? 0) - 48) <= 1,
			`${label}: collapsed to the icon rail`,
		);
		await page.screenshot({
			path: `${evidence}/${label.replace("/", "-")}-collapsed.png`,
		});
		await page.reload();
		await page.getByRole("button", { name: "Show files" }).waitFor();
		assert.equal(
			await page.evaluate(() =>
				localStorage.getItem("tedix-os:workspace-outputs-panel"),
			),
			"collapsed",
			`${label}: collapsed state is remembered`,
		);
		await page.getByRole("button", { name: "Show files" }).click();
		await page.getByRole("button", { name: "Hide files" }).waitFor();

		// The footer opens the library and Work in the side panel; the open
		// file stays in its tab on the way back.
		await panel.getByRole("button", { name: "Overview" }).click();
		await page.getByRole("heading", { name: "Overview" }).waitFor();
		await panel.getByRole("button", { name: "Work", exact: true }).click();
		await page
			.getByRole("region", { name: "Workspace work", exact: true })
			.waitFor();
		await page.screenshot({
			path: `${evidence}/${label.replace("/", "-")}-work.png`,
		});

		// Agents: this workspace links no skill and no agent has run in it.
		await panel.getByRole("button", { name: "Agents", exact: true }).click();
		await page
			.getByRole("region", { name: "Workspace agents" })
			.getByText("No agents work in this workspace yet")
			.waitFor();
		assert.equal(
			new URL(page.url()).searchParams.get("pane"),
			"agents",
			`${label}: the Agents view is in the address`,
		);

		// Esc closes the side panel and the chat takes the room.
		await page
			.getByRole("region", { name: "Workspace agents" })
			.getByText("No agents work in this workspace yet")
			.click();
		await page.keyboard.press("Escape");
		await page.locator('.canvas-surface[data-stage-open="false"]').waitFor();

		// Activity and approvals open from the header, their one entry point.
		await page
			.getByRole("button", { name: /^Activity and approvals:/ })
			.click();
		await page.locator("[data-approvals-popover]").waitFor();
		await page.screenshot({
			animations: "disabled",
			path: `${evidence}/${label.replace("/", "-")}-activity.png`,
		});
		await page.keyboard.press("Escape");
		await noOverflow(page, label);
		await context.close();
		console.log(`outputs panel ${label}: ok`);
	}

	// Agents in a workspace that links a skill: the tedi that owns the
	// skill is one row with its counts, and shows its latest runs and the
	// skill's run list when opened, wide and narrow.
	for (const [width, height, theme] of [
		[1280, 800, "light"],
		[375, 740, "dark"],
	] as const) {
		const label = `${width}/${theme}/agents`;
		const context = await browser.newContext({
			viewport: { width, height },
			colorScheme: theme,
			reducedMotion: "reduce",
			isMobile: width < 640,
			hasTouch: width < 640,
		});
		const page = await context.newPage();
		await routeFixture(page, theme);
		await page.goto(
			`${server.origin}/workspace/00000030-0000-4000-8000-000000000001?pane=agents`,
		);
		const agents = page.getByRole("region", { name: "Workspace agents" });
		const row = agents.locator(
			'[data-workspace-agent="tedi:00000010-0000-4000-8000-000000000001"]',
		);
		await row.waitFor();
		assert.match(
			(await row.textContent()) ?? "",
			/Reddit Scout/,
			`${label}: the tedi that owns the linked skill is an agent`,
		);
		await row
			.locator("[data-agent-counts]")
			.getByText(/today$/)
			.waitFor();
		assert.equal(
			await row.locator("[data-agent-run]").count(),
			0,
			`${label}: runs stay folded until asked for`,
		);
		await row.getByRole("button", { expanded: false }).click();
		await row.locator("[data-agent-run]").first().waitFor();
		await row
			.getByRole("link", { name: "Weekly revenue report · See all runs" })
			.waitFor();
		if (width < 640)
			await page
				.getByRole("group", { name: "Workspace pane" })
				.getByRole("button", { name: "Files", pressed: true })
				.waitFor();
		await page.evaluate(() => document.fonts.ready);
		await noOverflow(page, label);
		await page.screenshot({
			path: `${evidence}/${label.replaceAll("/", "-")}.png`,
		});
		await context.close();
		console.log(`outputs panel ${label}: ok`);
	}

	// The overview's Connected sources, wide and narrow.
	for (const [width, height, columns, theme] of [
		[1280, 800, 3, "light"],
		[375, 740, 1, "dark"],
	] as const) {
		const label = `${width}/${theme}/sources`;
		const context = await browser.newContext({
			viewport: { width, height },
			colorScheme: theme,
			reducedMotion: "reduce",
			isMobile: width < 640,
			hasTouch: width < 640,
		});
		const page = await context.newPage();
		await routeFixture(page, theme);
		await routeSources(page, sources);
		await page.goto(`${server.origin}${workspacePath}`);
		// A phone opens the Overview from its Files list, as a wide screen
		// does from the Files rail.
		if (width < 640)
			await page
				.getByRole("group", { name: "Workspace pane" })
				.getByRole("button", { name: "Files" })
				.click();
		await page
			.getByRole("complementary", { name: "Workspace files" })
			.getByRole("button", { name: "Overview" })
			.click();
		await page.evaluate(() => document.fonts.ready);
		await checkSources(page, label, columns);
		await context.close();
		console.log(`outputs panel ${label}: ok`);
	}

	// Phone: no side panel and no toggle; the bottom switcher shows one pane
	// at a time, and Files is the workspace's list.
	{
		const theme = "dark";
		const label = `375/${theme}`;
		const context = await browser.newContext({
			viewport: { width: 375, height: 740 },
			colorScheme: theme,
			reducedMotion: "reduce",
			isMobile: true,
			hasTouch: true,
		});
		const page = await context.newPage();
		await routeFixture(page, theme);
		await page.goto(`${server.origin}${workspacePath}`);
		const switcher = page.getByRole("group", { name: "Workspace pane" });
		await switcher.waitFor();
		assert(
			!(await page
				.getByRole("complementary", { name: "Workspace files" })
				.isVisible()),
			`${label}: the Files list waits for its tab on a phone`,
		);
		assert.equal(
			await page.getByRole("button", { name: /^(Hide|Show) files$/ }).count(),
			0,
			`${label}: no panel toggle on a phone`,
		);
		const switcherBox = await switcher.boundingBox();
		assert(
			switcherBox && Math.abs(switcherBox.y + switcherBox.height - 740) <= 1,
			`${label}: the switcher sits at the bottom`,
		);
		assert.deepEqual(
			await switcher.getByRole("button").allInnerTexts(),
			["Chat", "Files"],
			`${label}: Chat · Files`,
		);
		await switcher.getByRole("button", { name: "Files" }).click();
		const library = page.getByRole("complementary", {
			name: "Workspace files",
		});
		await library.waitFor();
		assert(
			!(await page
				.getByRole("complementary", { name: "Workspace chat" })
				.isVisible()),
			`${label}: one pane at a time`,
		);
		await noOverflow(page, label);
		await page.screenshot({
			path: `${evidence}/${label.replace("/", "-")}-files.png`,
		});
		await library
			.getByRole("button", { name: /Lindenquay: reconciliation note/ })
			.first()
			.click();
		await page.waitForFunction(() =>
			new URLSearchParams(location.search).get("workpiece"),
		);
		await page.getByRole("tab").first().waitFor();
		await noOverflow(page, label);
		await page.screenshot({
			path: `${evidence}/${label.replace("/", "-")}-opened.png`,
		});
		await context.close();
		console.log(`outputs panel ${label}: ok`);
	}
	// File housekeeping from a row's menu: versions, restore, a copy, a move.
	// Last, because it changes the sample workspace's files.
	{
		const label = "1280/light/housekeeping";
		const context = await browser.newContext({
			viewport: { width: 1280, height: 800 },
			colorScheme: "light",
			reducedMotion: "reduce",
		});
		const page = await context.newPage();
		await routeFixture(page, "light");
		await page.goto(`${server.origin}${workspacePath}`);
		const files = page
			.getByRole("complementary", { name: "Workspace files" })
			.getByRole("list", { name: "Files" });
		const actions = files
			.getByRole("button", {
				name: /^Actions for Lindenquay: reconciliation note/,
			})
			.first();
		await actions.waitFor({ state: "attached" });
		const title = ((await actions.getAttribute("aria-label")) ?? "").replace(
			"Actions for ",
			"",
		);
		// Give the file a second version, as an editor save would.
		await page.evaluate(
			async ({ workspaceId, title }) => {
				const call = async (path: string, json: unknown) => {
					const response = await fetch(
						`/api/rpc/osWorkspaces/outputs/${path}`,
						{
							method: "POST",
							headers: { "content-type": "application/json" },
							body: JSON.stringify({ json }),
						},
					);
					return (await response.json()).json;
				};
				const { items } = await call("list", { workspaceId });
				const outputId = items.find(
					(item: { title: string }) => item.title === title,
				).id;
				const { currentRevision } = await call("get", { outputId });
				await call("revise", {
					outputId,
					content: currentRevision.content,
					note: "Second save",
				});
			},
			{ workspaceId: workspacePath.split("/").pop()!, title },
		);
		const pick = async (entry: string, row = title) => {
			const more = files.getByRole("button", {
				name: `Actions for ${row}`,
				exact: true,
			});
			await more.locator("xpath=ancestor::li").hover();
			await more.click();
			await page.getByRole("menuitem", { name: entry }).click();
		};

		await pick("Version history");
		const history = page
			.getByRole("dialog")
			.filter({ hasText: "Version history" });
		await history.locator('[data-version="2"]').getByText("Current").waitFor();
		await history
			.locator('[data-version="2"]')
			.getByText("Second save")
			.waitFor();
		await history.locator('[data-version="1"]').waitFor();
		await page.screenshot({ path: `${evidence}/housekeeping-history.png` });
		await history.getByRole("button", { name: "View version 1" }).click();
		await page.locator("[data-version-content]").waitFor();
		await page.screenshot({ path: `${evidence}/housekeeping-version.png` });
		await page.getByRole("button", { name: "All versions" }).click();
		await history.getByRole("button", { name: "Restore version 1" }).click();
		const confirm = page.getByRole("alertdialog");
		await confirm.getByText("Nothing is deleted").waitFor();
		await confirm.getByRole("button", { name: "Restore", exact: true }).click();
		await confirm.waitFor({ state: "hidden" });
		// The restore is a third version; the two before it are still listed.
		const restored = history.locator('[data-version="3"]');
		await restored.getByText("Restored version 1").waitFor();
		await restored.getByText("Current").waitFor();
		assert.equal(
			await history.locator("[data-version]").count(),
			3,
			`${label}: restoring keeps every earlier version`,
		);
		await page.keyboard.press("Escape");
		await history.waitFor({ state: "hidden" });

		await pick("Duplicate");
		await files
			.getByRole("button", { name: `Actions for ${title} copy`, exact: true })
			.waitFor({ state: "attached" });

		const row = (name: string) =>
			files.getByRole("listitem").filter({
				has: page.getByRole("button", {
					name: `Actions for ${name}`,
					exact: true,
				}),
			});
		const original = row(title);
		const copy = row(`${title} copy`);
		await original
			.locator(".workspace-outputs-row")
			.click({ modifiers: ["ControlOrMeta"] });
		await copy
			.locator(".workspace-outputs-row")
			.click({ modifiers: ["ControlOrMeta"] });
		await pick("Archive 2 selected");
		assert.equal(await page.getByRole("alertdialog").count(), 0);
		await page.getByText("Archived 2 items", { exact: true }).waitFor();
		await original.waitFor({ state: "detached" });
		await copy.waitFor({ state: "detached" });
		await page.getByRole("button", { name: "Undo", exact: true }).click();
		await original.waitFor({ state: "attached" });
		await copy.waitFor({ state: "attached" });

		await pick("Move to workspace…", `${title} copy`);
		const picker = page
			.getByRole("dialog")
			.filter({ hasText: "Move to workspace" });
		const workspaces = picker.getByRole("radiogroup", { name: "Workspaces" });
		const choices = workspaces.getByRole("radio");
		await choices.nth(1).waitFor();
		await choices.first().press("ArrowDown");
		assert.equal(await choices.nth(1).getAttribute("aria-checked"), "true");
		await page.screenshot({ path: `${evidence}/housekeeping-move.png` });
		await picker.getByRole("button", { name: /^Move to / }).click();
		await picker.waitFor({ state: "hidden" });
		await files
			.getByRole("button", { name: `Actions for ${title} copy`, exact: true })
			.waitFor({ state: "detached" });
		await noOverflow(page, label);

		const panel = page.getByRole("complementary", { name: "Workspace files" });
		await panel.getByRole("button", { name: "New", exact: true }).click();
		await page.getByRole("menuitem", { name: "Doc", exact: true }).click();
		const tabs = page.getByRole("tablist", { name: "Open workpieces" });
		const rename = tabs.getByRole("textbox", { name: "Rename Untitled" });
		await rename.waitFor();
		await page.waitForFunction(() => {
			const field = document.activeElement;
			return (
				field instanceof HTMLInputElement &&
				field.getAttribute("aria-label") === "Rename Untitled" &&
				field.value === "Untitled" &&
				field.selectionStart === 0 &&
				field.selectionEnd === field.value.length
			);
		});
		await rename.fill("Discard this title");
		await rename.press("Escape");
		await rename.waitFor({ state: "hidden" });
		await tabs.getByRole("tab", { name: /^Untitled/ }).waitFor();
		await tabs.getByRole("button", { name: /^Close Untitled/ }).click();
		await files.getByRole("button", { name: /^Untitled/ }).click();
		await tabs.getByRole("tab", { name: /^Untitled/ }).waitFor();
		assert.equal(
			await rename.count(),
			0,
			"reopening a file leaves its title alone",
		);
		await context.close();
		console.log(`outputs panel ${label}: ok`);
	}
	console.log(`workspace outputs panel evidence: ${evidence}`);
} finally {
	await browser?.close();
	await server.stop();
}
