import assert from "node:assert/strict";
import { chromium, type Page } from "playwright";
import { appStarterSampleSheet } from "../src/lib/app-starter-sample";
import contract from "../src/runtime-apps/contract-reminders/preview.json";
import { startFixtureServer } from "./fixture-server";
import { routeSandboxProxy } from "./sandbox-proxy-router";

const starters = [
	{
		name: "Team absences",
		preview: "Avery Example",
		firstStep: "setting the team roster",
		firstScreen: "Choose the dates above to request time off",
	},
	{
		name: "Weekly hours",
		preview: "Trail signage",
		firstStep: "choosing five submitters",
		firstScreen: "Choose five submitters other than yourself",
	},
	{
		name: "Trip expenses",
		preview: "Avery Example owes Robin Example EUR 12.00",
		firstStep: "Set the trip roster and currency",
		firstScreen: "Add receipts to calculate transfers.",
	},
	{
		name: "Workshop tools",
		preview: "Cordless drill",
		firstStep: "Set the workshop roster",
		firstScreen: "Start by registering a tool below",
	},
	{
		name: "Design review",
		preview: "Trail guide intro",
		firstStep: "Choose the designer and reviewers",
		firstScreen: "Add the first version below",
	},
	{
		name: "Contract reminders",
		preview: "Sample equipment lease",
		firstStep: "Link the contract register sheet",
		firstScreen: "Link the contract register sheet in app settings",
	},
	{
		name: "Receipt review",
		preview: "EUR 18.40",
		firstStep: "Send a receipt photo",
		firstScreen: "No receipts yet.",
	},
	{
		name: "Receipt reconciliation",
		preview: "Bank CSV",
		firstStep: "select a bank CSV",
		firstScreen: "Receipt register CSV",
	},
];

const server = await startFixtureServer("/", { shared: false });
try {
	const browser = await chromium.launch();
	try {
		for (const width of [1280, 375]) {
			const page = await browser.newPage({
				viewport: { width, height: 850 },
				hasTouch: width === 375,
				colorScheme: width === 375 ? "dark" : "light",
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
	await routeSandboxProxy(page);
	const writesBeforeAdd: string[] = [];
	const requestsFromAppFrames: string[] = [];
	let inspecting = false;
	await page.route(/^https?:/, (route) => {
		const request = route.request();
		const url = new URL(request.url());
		if (url.origin !== server.origin) {
			// The Apps page may ask for integration logos. Keep them offline too.
			if (request.frame().parentFrame()) requestsFromAppFrames.push(url.origin);
			return route.abort();
		}
		if (
			inspecting &&
			/\/(?:osAppRuntime\/(?:open|call)|gadgets\/addTemplate|outputs\/create|resources\/create)$/.test(
				url.pathname,
			)
		)
			writesBeforeAdd.push(url.pathname);
		return route.fallback();
	});
	const rpc = async (method: string, input: unknown) => {
		const response = await page.request.post(
			`${server.origin}/api/rpc/osWorkspaces/${method}`,
			{ data: { json: input } },
		);
		assert(response.ok(), `${method}: ${await response.text()}`);
		return (await response.json()).json;
	};
	const workspaceName = `Fictional app studio ${width}`;
	const { workspace } = await rpc("workspaces/create", {
		name: workspaceName,
		visibility: "private",
	});
	const workspaceUrl = `${server.origin}/workspace/${workspace.id}`;
	const shots = process.env.STARTER_APP_SHOTS;
	const dialog = page.getByRole("dialog", {
		name: "Workspace apps",
		exact: true,
	});
	for (const { name, preview, firstStep, firstScreen } of starters) {
		const file = `${name.toLowerCase().replaceAll(" ", "-")}-${width}`;
		inspecting = true;
		if (name === "Trip expenses") {
			await page.goto(`${server.origin}/apps`);
			await page.getByRole("button", { name: "Browse workspace apps" }).click();
			const destination = page.getByRole("dialog", {
				name: "Browse workspace apps",
			});
			await destination.getByRole("combobox", { name: "Workspace" }).click();
			await page
				.getByRole("option", { name: workspaceName, exact: true })
				.click();
			await destination.getByRole("button", { name: "Browse apps" }).click();
		} else {
			await page.goto(`${workspaceUrl}?pane=files`);
			await page.getByRole("button", { name: "New", exact: true }).click();
			await page.getByRole("menuitem", { name: "App", exact: true }).click();
		}
		await dialog
			.getByRole("searchbox", { name: "Search workspace apps" })
			.fill(name);
		const card = dialog.getByRole("listitem", { name, exact: true });
		const thumbnail = card.locator("[data-app-starter-preview]");
		await thumbnail.scrollIntoViewIfNeeded();
		await card.getByText(firstStep, { exact: false }).waitFor();
		assert.equal(await thumbnail.getAttribute("inert"), "");
		const sample = thumbnail.frameLocator("iframe").frameLocator("iframe");
		await sample
			.getByText(preview, { exact: true })
			.first()
			.waitFor({ state: "attached" });
		assert(
			await card.evaluate(
				(node) => node.getBoundingClientRect().right <= innerWidth + 1,
			),
			`${name} card fits at ${width}px`,
		);
		if (shots) await card.screenshot({ path: `${shots}/preview-${file}.png` });
		assert.deepEqual(
			writesBeforeAdd,
			[],
			`${name} preview contacted a workspace runtime or performed a write`,
		);
		inspecting = false;
		await card.getByRole("button", { name: `Add ${name}` }).click();
		await dialog.waitFor({ state: "hidden" });

		const app = page
			.frameLocator(`iframe[title="${name}"]`)
			.frameLocator("iframe");
		await app.getByText(firstScreen, { exact: false }).first().waitFor();
		const body = app.locator("body");
		assert.equal(
			await body.evaluate(() =>
				Math.max(0, document.documentElement.scrollWidth - innerWidth),
			),
			0,
			`${name} app fits at ${width}px`,
		);
		if (shots) await page.screenshot({ path: `${shots}/open-${file}.png` });

		if (name === "Contract reminders") {
			const { output } = await rpc("outputs/create", {
				workspaceId: workspace.id,
				kind: "sheet",
				title: "Fictional contract register",
				content: appStarterSampleSheet({
					...contract.sheets.register,
					rows: [],
				}),
			});
			await rpc("resources/create", {
				workspaceId: workspace.id,
				slot: "register",
				selection: {
					providerId: "tedix",
					resourceType: "output",
					providerResourceId: output.id,
					name: output.title,
					connectionScope: "tenant",
					requiredScopes: [],
					metadata: {},
				},
			});
			await page.reload();
			await app
				.getByText(/Add the first contract to the register sheet/)
				.waitFor();
			if (shots) await page.screenshot({ path: `${shots}/empty-${file}.png` });
		}
		console.log(`${width}px ${name}: read-only preview and first screen`);
	}
	assert.deepEqual(
		requestsFromAppFrames,
		[],
		"App frames must not request external resources",
	);
}
