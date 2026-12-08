import assert from "node:assert/strict";
import { mkdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "playwright";
import {
	AREA_PROGRESS_STARTER,
	buildAreaProgressStarter,
} from "../scripts/build-area-progress-starter";
import { App as AreaProgress } from "../src/runtime-apps/work-progress/server.js";
import { startFixtureServer } from "./fixture-server";

// Journey: someone opens + New → App in a workspace. The gallery lists the
// shipped starter apps, each drawn on sample rows; the sheet that has a
// starter's columns is already chosen on its card. One click on Add opens the
// app, and it shows the rows of that workspace sheet, not the sample.

const workspaceId = "00000030-0000-4000-8000-000000000002";
const assets = new URL(
	"../../../plugins/tedix/skills/tedix-build-app/assets/",
	import.meta.url,
);
const evidence =
	process.env.TEDIX_SCREENSHOT_DIR ?? join(tmpdir(), "tedix-app-gallery");
await mkdir(evidence, { recursive: true });

const asset = (path: string) => readFile(new URL(path, assets), "utf8");
const sheetSlot = (slot: string, label: string) => ({
	slot,
	providerId: "tedix",
	tokenScope: "tenant",
	scopes: [],
	resourceType: "output",
	label,
});
const starters = [
	{
		name: "Declarative Dashboard",
		directory: "declarative-dashboard",
		files: [],
		resources: [
			sheetSlot("activity_sheet", "Activity sheet"),
			sheetSlot("snapshots_sheet", "Daily totals sheet"),
		],
	},
	{
		name: "Operations Directory",
		directory: "operations-directory",
		files: ["client.tsx", "server.ts", "README.md"],
		resources: [sheetSlot("items", "Queue sheet")],
	},
	{
		name: "Sheet Analytics Dashboard",
		directory: "analytics-dashboard",
		files: ["client.tsx", "server.ts", "README.md"],
		resources: [
			sheetSlot("activity_sheet", "Activity sheet"),
			sheetSlot("snapshots_sheet", "Daily totals sheet"),
		],
	},
];
const day = (daysAgo: number) =>
	new Date(Date.now() - daysAgo * 86_400_000).toISOString().slice(0, 10);
const sheets = [
	{
		title: "Community activity",
		columns: ["Date", "Channel", "Topic", "Title", "Upvotes"],
		rows: [
			[day(3), "r/fixtures", "Launch", "Fixture row one", 41],
			[day(2), "r/fixtures", "Launch", "Fixture row two", 17],
			[day(1), "r/selfhosted", "Guides", "Fixture row three", 5],
		],
	},
	{
		title: "Community totals",
		columns: ["Date", "Total score", "Contributions"],
		rows: [
			[day(2), 310, 12],
			[day(1), 377, 14],
		],
	},
	{
		title: "Support queue",
		columns: ["ID", "Title", "Owner", "Priority"],
		rows: [
			["Q-1", "Fixture queue item", "Ada", "High"],
			["Q-2", "Second queue item", "Grace", "Low"],
		],
	},
];

// Adding an app writes fixture state, so this spec owns its server.
const server = await startFixtureServer("/", { shared: false });
let browser: Browser | undefined;

function fixtureRpc(page: Page) {
	return async (method: string, input: unknown) => {
		const response = await page.request.post(
			`${server.origin}/api/rpc/${method}`,
			{ data: { json: input } },
		);
		assert(response.ok(), `${method}: ${await response.text()}`);
		return (await response.json()).json;
	};
}

async function seed(page: Page) {
	const rpc = fixtureRpc(page);
	for (const { title, columns, rows } of sheets)
		await rpc("osWorkspaces/outputs/create", {
			kind: "sheet",
			title,
			workspaceId,
			content: { kind: "sheet", columns, rows },
		});
	for (const starter of starters) {
		const manifest = JSON.parse(
			await asset(`${starter.directory}/manifest.json`),
		);
		const files = Object.fromEntries(
			await Promise.all(
				starter.files.map(async (file) => [
					file,
					await asset(`${starter.directory}/${file}`),
				]),
			),
		);
		const { blueprint } = await rpc("osWorkspaces/blueprints/create", {
			name: starter.name,
		});
		await rpc("osWorkspaces/blueprints/revise", {
			blueprintId: blueprint.id,
			definition: {
				gadgets: [
					{
						name: starter.name,
						manifest,
						...(starter.files.length > 0 ? { files } : {}),
					},
				],
				requirements: {
					version: 1,
					skills: [],
					connections: [],
					resources: starter.resources,
					policies: [],
					runtime: null,
					layout: null,
					outputs: [],
				},
			},
		});
		await rpc("osWorkspaces/blueprints/publish", { blueprintId: blueprint.id });
	}
}

async function openGallery(page: Page) {
	await page.goto(`${server.origin}/workspace/${workspaceId}`);
	const panel = page.getByRole("complementary", { name: "Workspace files" });
	await panel.getByRole("button", { name: "New", exact: true }).click();
	await page.getByRole("menuitem", { name: "App", exact: true }).click();
	const gallery = page.getByRole("dialog").filter({ hasText: "App gallery" });
	await gallery.getByRole("list", { name: "Starter apps" }).waitFor();
	return gallery;
}

const guest = (scope: Page | ReturnType<Page["locator"]>, title: string) =>
	scope.frameLocator(`iframe[title="${title}"]`).frameLocator("iframe");

try {
	browser = await chromium.launch({ headless: true });
	const context = await browser.newContext({
		viewport: { width: 1280, height: 900 },
		reducedMotion: "reduce",
	});
	const page = await context.newPage();
	await seed(page);

	// The gallery lists every starter with a drawn preview.
	{
		const gallery = await openGallery(page);
		const cards = gallery.getByRole("list", { name: "Starter apps" });
		assert.deepEqual(
			await cards
				.locator(":scope > li")
				.evaluateAll((nodes) =>
					nodes.map((node) => node.getAttribute("aria-label")),
				),
			[
				"Declarative Dashboard",
				"Operations Directory",
				"Sheet Analytics Dashboard",
			],
		);
		const declarative = cards.getByLabel("Declarative Dashboard", {
			exact: true,
		});
		const preview = declarative.locator("[data-app-starter-preview=drawn]");
		// Sample rows under the starter's own headers, not the workspace's sheet.
		await preview.getByText("Channel A").first().waitFor();
		assert.equal(await preview.getByText("r/fixtures").count(), 0);
		const directory = cards.getByLabel("Operations Directory", { exact: true });
		await guest(
			directory.locator("[data-app-starter-preview=drawn]"),
			"Operations Directory preview",
		)
			.getByText("Title 1", { exact: true })
			.waitFor();
		await guest(
			cards
				.getByLabel("Sheet Analytics Dashboard", { exact: true })
				.locator("[data-app-starter-preview=drawn]"),
			"Sheet Analytics Dashboard preview",
		)
			.getByText("Community Signals Dashboard")
			.waitFor();
		assert.equal(
			await cards.locator("[data-app-starter-preview=none]").count(),
			0,
			"every starter has a preview",
		);
		// The sheet holding each starter's columns is already chosen.
		await declarative
			.getByRole("combobox", { name: "Activity sheet" })
			.filter({ hasText: "Community activity" })
			.waitFor();
		await declarative
			.getByRole("combobox", { name: "Daily totals sheet" })
			.filter({ hasText: "Community totals" })
			.waitFor();
		await directory
			.getByRole("combobox", { name: "Queue sheet" })
			.filter({ hasText: "Support queue" })
			.waitFor();
		await page.screenshot({ path: `${evidence}/gallery-1280.png` });

		// One click adds the app; it opens on the workspace sheet's own rows.
		await gallery
			.getByRole("button", { name: "Add Declarative Dashboard" })
			.click();
		await gallery.waitFor({ state: "hidden" });
		const surface = page.locator("[data-catalog-surface]");
		await surface.getByText("r/fixtures").first().waitFor();
		assert.equal(await surface.getByText("Channel A").count(), 0);
		// Three activity rows in the window, and the newest daily total.
		const metric = (label: string) =>
			surface
				.locator("[data-slot=metric-item]", { hasText: label })
				.first()
				.textContent();
		assert.match((await metric("Items in window")) ?? "", /3/);
		assert.match((await metric("Latest score")) ?? "", /377/);
		await page.screenshot({ path: `${evidence}/added-declarative-1280.png` });
		console.log(
			"PASS gallery previews, and a one-click declarative app reads its sheet",
		);
	}

	// An app with its own code is added the same way.
	{
		const gallery = await openGallery(page);
		await gallery
			.getByRole("button", { name: "Add Operations Directory" })
			.click();
		await gallery.waitFor({ state: "hidden" });
		await guest(page, "Operations Directory")
			.getByText("Fixture queue item")
			.waitFor();
		await page.screenshot({ path: `${evidence}/added-runtime-1280.png` });
		console.log("PASS a one-click app with its own code reads its sheet");
	}

	// Publish the built app locally, then exercise its server and client against
	// a fixture Work capability that checks the installed project binding.
	{
		const rpc = fixtureRpc(page);
		const { blueprint } = await rpc(
			"osWorkspaces/blueprints/create",
			AREA_PROGRESS_STARTER,
		);
		await rpc("osWorkspaces/blueprints/revise", {
			blueprintId: blueprint.id,
			definition: await buildAreaProgressStarter(),
		});
		await rpc("osWorkspaces/blueprints/publish", { blueprintId: blueprint.id });
		await rpc("osWorkspaces/blueprints/setVisibility", {
			blueprintId: blueprint.id,
			visibility: "catalog",
		});
		const gallery = await openGallery(page);
		const card = gallery.getByLabel(AREA_PROGRESS_STARTER.name, {
			exact: true,
		});
		const add = card.getByRole("button", { name: "Add Area progress" });
		await card
			.getByText("Link a Work area in Resources to add this app.")
			.waitFor();
		await card
			.getByText("Live Work data appears after you add the app.")
			.waitFor();
		assert(await add.isDisabled());
		assert.equal(await card.locator("iframe").count(), 0);

		const projectId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
		for (const [id, name, slot] of [
			["bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", "Other area", "other_area"],
			[projectId, "Fixture area", "linked_area"],
		] as const)
			await rpc("osWorkspaces/resources/create", {
				workspaceId,
				slot,
				selection: {
					providerId: "tedix",
					connectionScope: "tenant",
					resourceType: "project",
					providerResourceId: id,
					name,
					requiredScopes: [],
					metadata: {},
				},
			});

		await page.route("**/api/rpc/osAppRuntime/call", async (route) => {
			const { gadgetId, method } = route.request().postDataJSON().json;
			assert.equal(method, "progress");
			const { currentRevision } = await rpc("osWorkspaces/gadgets/get", {
				workspaceId,
				gadgetId,
			});
			const { config, resourceGrants } = currentRevision.manifest;
			assert.equal(config.settings.baseUrl, server.origin);
			assert.deepEqual(resourceGrants, [
				{ slot: "linked_area", operations: ["work.read"] },
			]);
			const app = new AreaProgress(
				{},
				{
					CONFIG: config,
					TEDIX: {
						async workRead(slot: string, args: unknown) {
							assert.equal(slot, "linked_area");
							assert.deepEqual(args, { view: "progress", projectId });
							return {
								project: { id: projectId, name: "Fixture area" },
								counts: {
									total: 7,
									open: 3,
									moving: 1,
									stuck: 0,
									landedUnverified: 0,
									waitingOnPerson: 0,
								},
								signalCoverage: 3,
								waves: [],
								exceptions: [],
								blockers: [],
								epic: null,
							};
						},
					},
				},
			);
			await route.fulfill({ json: { json: { result: await app.progress() } } });
		});
		await openGallery(page);
		await card.getByRole("combobox", { name: "Work area" }).click();
		await page.getByRole("option", { name: "Fixture area" }).click();
		await add.click();
		await gallery.waitFor({ state: "hidden" });
		const app = guest(page, AREA_PROGRESS_STARTER.name);
		await app.getByRole("heading", { name: "Fixture area" }).waitFor();
		assert.equal(
			await app
				.locator(".tiles div")
				.filter({ hasText: "Total" })
				.locator("dd")
				.textContent(),
			"7",
		);
		console.log(
			"PASS the built Area progress starter reads the selected area's counts",
		);
	}

	// On a phone the gallery is one column and nothing overflows sideways.
	{
		const phone = await browser.newContext({
			viewport: { width: 375, height: 812 },
			reducedMotion: "reduce",
		});
		const small = await phone.newPage();
		await small.goto(`${server.origin}/workspace/${workspaceId}?pane=files`);
		await small.getByRole("button", { name: "New", exact: true }).click();
		await small.getByRole("menuitem", { name: "App", exact: true }).click();
		const gallery = small
			.getByRole("dialog")
			.filter({ hasText: "App gallery" });
		await gallery
			.locator("[data-app-starter-preview=drawn]")
			.first()
			.getByText("Channel A")
			.first()
			.waitFor();
		assert(
			await small.evaluate(
				() => document.documentElement.scrollWidth <= innerWidth + 1,
			),
			"phone gallery: no horizontal page overflow",
		);
		const body = gallery.locator("[data-slot=dialog-body]");
		assert(
			await body.evaluate((node) => node.scrollWidth <= node.clientWidth + 1),
			"phone gallery: cards fit the dialog",
		);
		await small.screenshot({ path: `${evidence}/gallery-375.png` });
		await phone.close();
		console.log("PASS gallery fits a phone");
	}
} finally {
	await browser?.close();
	await server.stop();
}
