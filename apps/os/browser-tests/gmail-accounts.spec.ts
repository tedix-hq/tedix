import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { chromium } from "playwright";
import { startFixtureServer } from "./fixture-server";

// Gmail and Sheets with an active credential and missing Google permissions.
const evidence =
	process.env.TEDIX_SCREENSHOT_DIR ??
	new URL("../node_modules/.cache/gmail-accounts/", import.meta.url).pathname;
await mkdir(evidence, { recursive: true });
const server = await startFixtureServer();
const browser = await chromium.launch({ headless: true });

const identityScope = "https://www.googleapis.com/auth/userinfo.email";
const gmailScope = "https://www.googleapis.com/auth/gmail.readonly";
const gmailApp = {
	appId: "00000000-0000-4000-8000-00000000a0a1",
	appSlug: "google-gmail",
	appName: "Google Gmail",
	source: "app",
};
const tedixApp = {
	appId: "00000000-0000-4000-8000-00000000a0a2",
	appSlug: "google-gmail-tedix",
	appName: "Google Gmail Tedix",
	source: "app",
};

/** The personal Gmail rows the API returns once a second account is added. */
function gmailAccounts(template: Record<string, unknown>) {
	const provider = {
		...(template.provider as Record<string, unknown>),
		credentialProfile: {
			scopeGroups: [
				{ id: "identity", label: "Identity", scopes: [identityScope] },
				{ id: "mail", label: "Mail", scopes: [gmailScope] },
			],
		},
	};
	const account = (
		id: string,
		extra: Record<string, unknown>,
		scopes: string[],
	) => ({
		...template,
		provider,
		scope: "user",
		accountState: "present",
		connectionInstanceId: id,
		bindingTargets: [gmailApp, tedixApp],
		connection: {
			appId: "google-gmail",
			providerName: "Google Gmail",
			status: "connected",
			connectedAt: null,
			tokenExpiresAt: null,
			scopes,
			tokenScope: "user",
		},
		capabilities: [
			{
				id: "identity",
				label: "Identity",
				requiredScopes: [identityScope],
				state: scopes.includes(identityScope) ? "connected" : "not_configured",
				setupUrl: `/account/connections?connect=google-gmail&connectionInstanceId=${id}&capability=identity`,
				verified: true,
			},
			{
				id: "mail",
				label: "Mail",
				requiredScopes: [gmailScope],
				state: "connected",
				setupUrl: `/account/connections?connect=google-gmail&connectionInstanceId=${id}&capability=mail`,
				verified: true,
			},
		],
		...extra,
	});
	return [
		account(
			"00000000-0000-4000-8000-0000000000a1",
			{
				instanceLabel: "Gmail (default)",
				accountEmail: "owner@solstice.example",
				isDefault: true,
				references: [gmailApp],
			},
			[identityScope, gmailScope],
		),
		account(
			"00000000-0000-4000-8000-0000000000a2",
			{
				instanceLabel: "Account",
				accountEmail: "sam@solstice.example",
				isDefault: false,
				references: [tedixApp],
			},
			[gmailScope],
		),
	];
}

try {
	for (const [width, theme] of [
		[375, "dark"],
		[1280, "light"],
	] as const) {
		const label = `${width}/${theme}`;
		const page = await browser.newPage({
			viewport: { width, height: 900 },
			colorScheme: theme,
			reducedMotion: "reduce",
		});
		const errors: string[] = [];
		page.on("pageerror", (error) => errors.push(error.message));
		await page.route(
			"**/api/rpc/connections/getConnectionsOverview*",
			async (route) => {
				const response = await route.fetch();
				const body = await response.json();
				if (body.json?.scope !== "personal")
					return route.fulfill({ response, json: body });
				const rows = body.json.rows as Record<string, unknown>[];
				const template = rows.find(
					(row) => (row.provider as { appId: string }).appId === "google-gmail",
				);
				assert.ok(template, "fixture has a personal Gmail row");
				body.json.rows = [
					...rows.filter((row) => row !== template),
					...gmailAccounts(template),
				];
				body.json.total = body.json.rows.length;
				await route.fulfill({ response, json: body });
			},
		);
		await page.goto(`${server.origin}/account/connections`);
		const gmail = page.locator(
			'[aria-label="Connected accounts"] > li[data-account-group="google-gmail"]',
		);
		await gmail.waitFor();
		await page.evaluate(() => document.fonts.ready);
		assert.equal(
			await page.locator('li[data-account-group="google-gmail"]').count(),
			1,
			`${label}: Gmail is one app row`,
		);
		await page.getByRole("button", { name: "Gmail details" }).click();

		// One row per account ID, never a "Default account" twin.
		const accounts = gmail.locator("li[data-account-row]");
		assert.equal(await accounts.count(), 2, `${label}: two account rows`);
		assert.deepEqual(
			await accounts.evaluateAll((items) =>
				items.map((item) => item.getAttribute("data-account-row")),
			),
			[
				"00000000-0000-4000-8000-0000000000a1",
				"00000000-0000-4000-8000-0000000000a2",
			],
			`${label}: one row per account ID`,
		);
		const opened = await gmail.innerText();
		assert.ok(
			!opened.includes("Default account"),
			`${label}: no unnamed default twin`,
		);

		const [owner, second] = [accounts.nth(0), accounts.nth(1)];
		const ownerText = await owner.innerText();
		const secondText = await second.innerText();
		assert.ok(
			ownerText.includes("owner@solstice.example"),
			`${label}: the default account shows its Gmail address`,
		);
		assert.equal(await owner.getByText("Default", { exact: true }).count(), 1);
		assert.ok(
			ownerText.includes("Used by Google Gmail"),
			`${label}: the default binding`,
		);
		assert.ok(
			secondText.includes("sam@solstice.example"),
			`${label}: the second account address`,
		);
		assert.ok(
			secondText.includes("Account · Used by Google Gmail Tedix"),
			`${label}: the named account binding`,
		);
		assert.equal(
			await page
				.locator('[data-capability-subnav] [aria-current="page"]')
				.innerText(),
			"Only you",
		);
		assert.equal(await gmail.locator("[data-account-status]").count(), 2);
		// The Badge adapter's display: contents wrapper has no layout box.
		const statusPill = "[data-account-status] > *";
		const firstStatus = await owner
			.locator(statusPill)
			.filter({ hasText: /^Connected$/ })
			.boundingBox();
		const secondStatus = await second
			.locator(statusPill)
			.filter({ hasText: /^Connected · Limited access$/ })
			.boundingBox();
		assert.ok(firstStatus, `${label}: default account status is visible`);
		assert.ok(secondStatus, `${label}: second account status is visible`);
		assert.ok(
			Math.abs(firstStatus.x - secondStatus.x) <= 1,
			`${label}: account statuses align`,
		);
		assert.ok(
			await second
				.getByRole("button", { name: "Reconnect Gmail sam@solstice.example" })
				.isVisible(),
		);
		const googleWording = "See your primary Google Account email address";
		assert.ok(
			!opened.includes(googleWording),
			`${label}: consent wording starts hidden`,
		);
		const permissionTrigger = second.getByRole("button", {
			name: "Permissions for sam@solstice.example",
		});
		await permissionTrigger.press("Enter");
		assert.ok(
			await second.getByText(googleWording, { exact: true }).isVisible(),
		);
		assert.equal(
			await second
				.getByRole("link", { name: "Set up Identity" })
				.getAttribute("href"),
			"/account/connections?connect=google-gmail&connectionInstanceId=00000000-0000-4000-8000-0000000000a2&capability=identity",
		);
		await permissionTrigger.press("Enter");

		const sheets = page.locator('[data-account-group="google-sheets"]');
		const sheetsTrigger = sheets.getByRole("button", {
			name: "Google Sheets details",
		});
		const gmailCaret = await gmail
			.getByRole("button", { name: "Gmail details" })
			.locator(":scope > svg")
			.boundingBox();
		const sheetsCaret = await sheetsTrigger
			.locator(":scope > svg")
			.boundingBox();
		assert.ok(gmailCaret && sheetsCaret);
		assert.ok(
			Math.abs(gmailCaret.x - sheetsCaret.x) <= 1,
			`${label}: disclosure buttons align with or without Reconnect`,
		);
		await sheetsTrigger.click();
		assert.equal(await sheets.locator("[data-account-status]").count(), 1);
		assert.equal(
			await sheets.getByRole("button", { name: /^Reconnect/ }).count(),
			1,
		);
		assert.ok(!(await sheets.innerText()).includes(googleWording));
		await gmail.evaluate((element) =>
			element.scrollIntoView({ block: "center" }),
		);
		await page.screenshot({
			path: `${evidence}gmail-sheets-${width}-${theme}.png`,
			animations: "disabled",
		});
		await sheets
			.getByRole("button", { name: "Permissions", exact: true })
			.click();
		assert.ok(
			await sheets.getByText(googleWording, { exact: true }).isVisible(),
		);
		assert.ok(
			await sheets.getByRole("link", { name: "Set up Identity" }).isVisible(),
		);

		await sheets.screenshot({
			path: `${evidence}sheets-permissions-${width}-${theme}.png`,
			animations: "disabled",
		});
		for (const [slug, text] of [
			["google-gmail", "Google Gmail uses owner@solstice.example"],
			["google-gmail-tedix", "Google Gmail Tedix uses sam@solstice.example"],
		] as const)
			assert.ok(
				(
					await gmail.locator(`[data-app-account="${slug}"]`).innerText()
				).includes(text),
				`${label}: ${text}`,
			);
		await gmail
			.getByRole("button", {
				name: "Use sam@solstice.example for Google Gmail",
			})
			.click();
		const switchAccount = page.getByRole("dialog", {
			name: "Change the account for Google Gmail?",
		});
		assert.ok(
			(await switchAccount.innerText()).includes(
				"Google Gmail will use sam@solstice.example",
			),
			`${label}: switching confirms the account and the app`,
		);
		await switchAccount.getByRole("button", { name: "Cancel" }).click();
		await switchAccount.waitFor({ state: "hidden" });
		assert.ok(
			(
				await gmail.locator('[data-app-account="google-gmail"]').innerText()
			).includes("Google Gmail uses owner@solstice.example"),
			`${label}: cancelling keeps the app on its original mailbox`,
		);

		const overflow = await page.evaluate(
			() => document.documentElement.scrollWidth - innerWidth,
		);
		assert.equal(overflow, 0, `${label}: horizontal overflow`);
		assert.deepEqual(errors, [], `${label}: no page errors`);
		await page.close();
	}
	console.log(
		`PASS: Gmail and Sheets at phone and desktop widths; screenshots in ${evidence}`,
	);
} finally {
	await browser.close();
	await server.stop();
}
