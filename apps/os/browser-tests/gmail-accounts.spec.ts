import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { chromium } from "playwright";
import { startFixtureServer } from "./fixture-server";

// Two Gmail accounts keep their own status, permissions, and app assignment
// when switching accounts at phone and desktop widths.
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
		await gmail.nth(1).waitFor();
		await page.evaluate(() => document.fonts.ready);
		const owner = gmail.filter({ hasText: "owner@solstice.example" });
		const second = gmail.filter({ hasText: "sam@solstice.example" });
		assert.match(await owner.innerText(), /Connected.*1 app/s);
		assert.match(await second.innerText(), /Limited.*1 app/s);
		await second
			.getByRole("button", { name: "Gmail sam@solstice.example details" })
			.click();
		const panel = page.getByRole("dialog", { name: "Gmail", exact: true });
		await panel
			.getByRole("button", { name: "Reconnect Gmail sam@solstice.example" })
			.waitFor();
		const picker = panel.getByRole("combobox", { name: "Choose an account" });
		assert.match(await picker.innerText(), /sam@solstice.example/);
		await picker.click();
		await page
			.getByRole("option", { name: "owner@solstice.example (default)" })
			.click();
		await panel
			.getByRole("link", { name: "Google Gmail", exact: true })
			.waitFor();
		await picker.click();
		await page
			.getByRole("option", { name: "sam@solstice.example", exact: true })
			.click();

		const googleWording = "See your primary Google Account email address";
		assert.equal(
			await panel.getByText(googleWording, { exact: true }).count(),
			0,
		);
		await panel
			.getByRole("button", { name: "Permissions", exact: true })
			.press("Enter");
		await panel.getByText(googleWording, { exact: true }).waitFor();
		assert.equal(
			await panel
				.getByRole("link", { name: "Set up Identity" })
				.getAttribute("href"),
			"/account/connections?connect=google-gmail&connectionInstanceId=00000000-0000-4000-8000-0000000000a2&capability=identity",
		);
		if (width === 375) {
			await panel
				.getByRole("button", {
					name: "Use sam@solstice.example for Google Gmail",
				})
				.click();
			const switchAccount = page.getByRole("dialog", {
				name: "Change the account for Google Gmail?",
			});
			assert.match(
				await switchAccount.innerText(),
				/Google Gmail will use sam@solstice.example/,
			);
			await switchAccount.getByRole("button", { name: "Cancel" }).click();
			await switchAccount.waitFor({ state: "hidden" });
			assert.match(
				await panel.locator('[data-app-account="google-gmail"]').innerText(),
				/Google Gmail uses owner@solstice.example/,
			);
		}
		await panel.getByRole("button", { name: "Close", exact: true }).click();
		await panel.waitFor({ state: "hidden" });

		await page.getByRole("button", { name: "Google Sheets details" }).click();
		const sheets = page.getByRole("dialog", {
			name: "Google Sheets",
			exact: true,
		});
		await sheets.getByRole("button", { name: /^Reconnect/ }).waitFor();
		assert.equal(
			await sheets.getByRole("combobox", { name: "Choose an account" }).count(),
			0,
		);
		assert.equal(
			await sheets.getByText(googleWording, { exact: true }).count(),
			0,
		);
		await sheets
			.getByRole("button", { name: "Permissions", exact: true })
			.click();
		await sheets.getByText(googleWording, { exact: true }).waitFor();
		await sheets.getByRole("link", { name: "Set up Identity" }).waitFor();
		await page.screenshot({
			path: `${evidence}/sheets-permissions-${width}-${theme}.png`,
		});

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
