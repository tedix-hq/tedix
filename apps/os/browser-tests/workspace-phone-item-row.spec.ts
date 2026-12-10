import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Page } from "playwright";
import { startFixtureServer } from "./fixture-server";
import { workpieceViewMenu } from "./workpiece-views";

// Journey: a person opens a document in a workspace on a phone and switches
// views from the item's "View" menu; the document sits under just two rows
// (top bar, one-line item row), starting at least 60px higher than it did with
// three, and the menu and each view choice are thumb-sized (44px).
const workspaceId = "00000030-0000-4000-8000-000000000001";
const outputId = "00000040-0000-4000-8000-000000000001";
const docPath = `/workspace/${workspaceId}?workpiece=output%3A${outputId}&pane=workpiece`;
/** Where the open item started with three rows above it, at 375 x 812. */
const OLD_CONTENT_TOP = 171;
const evidence =
	process.env.TEDIX_SCREENSHOT_DIR ??
	join(tmpdir(), "tedix-workspace-phone-item-row");
await mkdir(evidence, { recursive: true });

// Installing the Doc's editor writes fixture state, so this spec owns its server.
const server = await startFixtureServer("/", { shared: false });
const browser = await chromium.launch({ headless: true });

async function chrome(page: Page) {
	return page.evaluate(() => {
		const box = (selector: string) =>
			document.querySelector(selector)?.getBoundingClientRect();
		const content = box(".canvas-stage-content");
		const rows = [
			...document.querySelectorAll(
				".canvas-workspace-header, .canvas-workpiece-bar",
			),
		].filter((row) => {
			const rect = row.getBoundingClientRect();
			return rect.height > 0 && content && rect.top < content.top;
		}).length;
		// Every control in the item's row shares one line.
		const controls = [
			...document.querySelectorAll(
				".canvas-workpiece-tabs, .canvas-workpiece-controls > *",
			),
		]
			.map((child) => child.getBoundingClientRect())
			.filter((rect) => rect.width > 0 && rect.height > 0);
		const tops = controls.map((rect) => rect.top);
		return {
			rows,
			contentTop: Math.round(content?.top ?? -1),
			barLines:
				tops.length === 0
					? 0
					: Math.max(...tops) - Math.min(...tops) < 8
						? 1
						: 2,
			sideways: document.documentElement.scrollWidth > innerWidth,
		};
	});
}

try {
	const setup = await browser.newPage();
	const response = await setup.request.post(
		`${server.origin}/api/rpc/osWorkspaces/gadgets/installOutputEditor`,
		{ data: { json: { workspaceId, outputId, kind: "document" } } },
	);
	assert(response.ok(), `install the Doc editor: ${await response.text()}`);
	await setup.close();

	{
		const width = 375;
		const theme = "dark";
		const context = await browser.newContext({
			viewport: { width, height: 812 },
			colorScheme: theme,
			reducedMotion: "reduce",
			isMobile: true,
			hasTouch: true,
		});
		const page = await context.newPage();
		page.setDefaultNavigationTimeout(120_000);
		const label = `${width}/${theme}`;
		await page.goto(`${server.origin}${docPath}`, {
			waitUntil: "domcontentloaded",
		});
		const menuButton = workpieceViewMenu(page);
		await menuButton.waitFor();
		await page
			.getByRole("button", { name: "Share this file", exact: true })
			.waitFor();
		const menuBox = await menuButton.boundingBox();
		assert(
			menuBox && menuBox.width >= 44 && menuBox.height >= 44,
			`${label}: the view menu keeps a 44px hit target`,
		);

		const layout = await chrome(page);
		assert.equal(
			layout.rows,
			2,
			`${label}: two rows above the open item (top bar, item row)`,
		);
		assert.equal(layout.barLines, 1, `${label}: the item row is one line`);
		assert(
			layout.contentTop <= OLD_CONTENT_TOP - 60,
			`${label}: the item starts at ${layout.contentTop}px, at least 60px above ${OLD_CONTENT_TOP}px`,
		);
		assert.equal(layout.sideways, false, `${label}: no sideways scroll`);
		assert.equal(
			await page.getByRole("group", { name: "Active workpiece view" }).count(),
			0,
			`${label}: no separate row of view tabs`,
		);
		await page.screenshot({
			path: join(evidence, `${width}-${theme}-doc.png`),
		});

		const views = ["Doc", "Code", "Operations", "Connections"];
		for (const view of views.toReversed()) {
			await menuButton.click();
			const menu = page.getByRole("menu");
			const items = menu.getByRole("menuitemradio");
			await items.first().waitFor();
			assert.deepEqual(
				(await items.allInnerTexts()).map((text) => text.trim()),
				views,
				`${label}: the menu lists every view`,
			);
			for (const item of await items.all()) {
				const box = await item.boundingBox();
				assert(
					box && box.height >= 44,
					`${label}: every view is a 44px choice`,
				);
			}
			if (view === views.at(-1))
				await page.screenshot({
					path: join(evidence, `${width}-${theme}-doc-menu.png`),
				});
			await menu
				.getByRole("menuitemradio", { name: view, exact: true })
				.click();
			await menu.waitFor({ state: "hidden" });
			assert.equal(
				await menuButton.getAttribute("aria-label"),
				`View: ${view}`,
				`${label}: ${view} opens`,
			);
			const after = await chrome(page);
			assert.equal(after.barLines, 1, `${label}/${view}: still one line`);
			assert.equal(
				after.sideways,
				false,
				`${label}/${view}: no sideways scroll`,
			);
		}
		await page.unrouteAll({ behavior: "ignoreErrors" });
		await context.close();
		console.log(`workspace phone item row ${width}/${theme}: ok`);
	}
	const desktop = await browser.newPage({
		viewport: { width: 1280, height: 800 },
		reducedMotion: "reduce",
	});
	await desktop.goto(`${server.origin}${docPath}`, {
		waitUntil: "domcontentloaded",
	});
	const actions = desktop.locator(".canvas-workpiece-actions");
	const share = actions.getByRole("button", { name: "Share this file" });
	await share.waitFor();
	assert(
		await desktop.getByRole("list", { name: "Files", exact: true }).isVisible(),
	);
	assert(
		await desktop
			.getByRole("complementary", { name: "Workspace chat" })
			.isVisible(),
	);
	await desktop
		.getByRole("tablist", { name: "Open workpieces" })
		.getByRole("tab")
		.press("Shift+F10");
	await desktop.getByRole("menuitem", { name: "Rename", exact: true }).click();
	const rename = desktop.getByRole("textbox", { name: /^Rename / });
	// The active-tab highlight follows the tab one frame after the field
	// replaces it, so a busy machine can catch it over the field's left end.
	// Wait for the layout to settle; a lasting overlap still fails.
	await desktop
		.waitForFunction(
			(input) => {
				const { left, right, top, height } = input.getBoundingClientRect();
				return [left + 4, right - 4].every(
					(x) => document.elementFromPoint(x, top + height / 2) === input,
				);
			},
			await rename.elementHandle(),
			{ timeout: 2_000 },
		)
		.catch(() =>
			assert.fail(
				"Both ends of the rename field are clickable beside the Office controls",
			),
		);
	for (const action of await actions.getByRole("button").all())
		await action.click({ trial: true });
	await rename.press("Escape");
	await share.click();
	await desktop.getByRole("dialog", { name: /^Share / }).waitFor();
	await desktop.close();
	console.log(
		`PASS Office item row at 375px and 1280px; screenshots in ${evidence}`,
	);
} finally {
	await browser.close();
	await server.stop();
}
