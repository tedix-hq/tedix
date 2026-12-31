import assert from "node:assert/strict";
import { chromium, type Page } from "playwright";
import { startFixtureServer } from "./fixture-server";

const path = "/blueprints?view=explore";
const server = await startFixtureServer(path, { shared: false });
try {
	const browser = await chromium.launch();
	try {
		for (const width of [1440, 375]) {
			const page = await browser.newPage({
				viewport: { width, height: 900 },
				isMobile: width === 375,
				hasTouch: width === 375,
			});
			try {
				await checkWidth(page, width);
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

async function checkWidth(page: Page, width: number) {
	async function rpc<T>(route: string, input: unknown): Promise<T> {
		const response = await page.request.post(
			`${server.origin}/api/rpc/${route}`,
			{ data: { json: input } },
		);
		assert(response.ok(), `${route}: ${await response.text()}`);
		return (await response.json()).json;
	}
	const fits = async (label: string) => {
		const overflow = await page.evaluate(
			() => document.documentElement.scrollWidth - window.innerWidth,
		);
		assert(overflow <= 0, `${label} overflows ${width}px by ${overflow}px`);
	};
	const shot = async (label: string) => {
		const dir = process.env.TEMPLATE_STARTER_SHOTS;
		if (dir)
			await page.screenshot({
				path: `${dir}/${label}-${width}.png`,
				fullPage: true,
			});
	};
	const sourceName = `Alex onboarding ${width}`;
	const { workspace } = await rpc<{ workspace: { id: string } }>(
		"osWorkspaces/workspaces/create",
		{ name: sourceName, visibility: "private" },
	);
	await rpc("osWorkspaces/outputs/create", {
		workspaceId: workspace.id,
		kind: "document",
		title: "First-week checklist",
		content: {
			kind: "document",
			blocks: [
				{
					type: "checklist",
					items: [{ text: "Meet your buddy", checked: true }],
				},
			],
		},
	});
	await rpc("osWorkspaces/outputs/create", {
		workspaceId: workspace.id,
		kind: "document",
		title: "Private manager notes",
		content: {
			kind: "document",
			blocks: [{ type: "paragraph", text: "Alex needs a performance plan" }],
		},
	});
	await rpc("workItems/create", {
		workspaceId: workspace.id,
		title: "Review the starter guide",
		dueDate: "2026-12-01",
	});

	await page.goto(`${server.origin}/workspace/${workspace.id}`);
	await page.getByRole("button", { name: "Workspace actions" }).click();
	await page.getByRole("menuitem", { name: "Save as template" }).click();
	const dialog = page.getByRole("dialog");
	const templateName = `First week ${width}`;
	await dialog.getByRole("textbox").first().fill(templateName);
	await dialog
		.getByRole("checkbox", { name: "Choose starter documents and tasks" })
		.click();
	await dialog.getByRole("checkbox", { name: "First-week checklist" }).click();
	await dialog.getByLabel("Starter document preview").waitFor();
	await dialog
		.getByRole("checkbox", { name: "Review the starter guide" })
		.click();
	const preview = dialog.getByLabel("Starter document preview");
	assert.equal(await preview.inputValue(), "- [ ] Meet your buddy");
	assert.equal(
		await dialog
			.getByRole("checkbox", { name: "Private manager notes" })
			.getAttribute("aria-checked"),
		"false",
	);
	await fits("save dialog");
	await shot("save-dialog");
	await dialog.getByRole("button", { name: "Save template" }).click();
	await dialog.getByText("Open Templates").waitFor();
	await page.keyboard.press("Escape");

	const { items } = await rpc<{
		items: Array<{ id: string; name: string }>;
	}>("osWorkspaces/blueprints/list", { limit: 100 });
	const blueprint = items.find(({ name }) => name === templateName);
	assert(blueprint, "saved template is listed");
	await rpc("osWorkspaces/blueprints/publish", { blueprintId: blueprint.id });
	await rpc("osWorkspaces/blueprints/setVisibility", {
		blueprintId: blueprint.id,
		visibility: "catalog",
	});

	await page.goto(`${server.origin}${path}`);
	await page.getByLabel("Search template gallery").fill(templateName);
	const name = page.getByRole("textbox", {
		name: `Workspace name for ${templateName}`,
	});
	const form = page.locator("form").filter({ has: name });
	await name.fill(`Jamie onboarding ${width}`);
	const create = form.getByRole("button", { name: "Create workspace" });
	for (const text of [
		"First-week checklist",
		"Onboarding setup",
		"Review the starter guide",
	])
		await form.getByText(text).first().waitFor();
	assert.equal(await form.getByText("Private manager notes").count(), 0);
	assert.equal(await create.isDisabled(), true);
	await form.getByLabel("Start date").fill("2027-01-11");
	await form.getByLabel("Buddy").fill("Jamie");
	await fits("setup form");
	await shot("setup-form");
	const button = await create.boundingBox();
	assert(
		button && button.x >= 0 && button.x + button.width <= width,
		"Create workspace fits the viewport",
	);
	const created = page
		.waitForRequest("**/api/rpc/osWorkspaces/blueprints/instantiateFromGallery")
		.then((request) => request.postDataJSON().json);
	await create.click();

	await form.getByText("Open").first().waitFor();
	const request = await created;
	assert.deepEqual(request.starterSetup, {
		revisionId: request.starterSetup.revisionId,
		startDate: "2027-01-11",
		buddy: "Jamie",
	});
	assert.deepEqual(Object.keys(request).sort(), [
		"blueprintId",
		"sheetInputs",
		"starterSetup",
		"workspaceName",
	]);
	console.log(`template-starter-content ${width}px ok`);
}
