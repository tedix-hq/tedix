import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "playwright";
import { startFixtureServer } from "./fixture-server";

// Journey: on a phone, a guest without an account opens a permanent share
// link and an owner manages it:
// - `/s/<id>` opens the sample company's shared app, keeps its session under
//   the link id, and resumes on reload;
// - links inside the app open outside pages in a new tab without an opener,
//   and Tedix share links in the same tab;
// - an old `/guest#token=` link moves to its `/s/<id>` address;
// - an unknown id says so and shows nothing;
// - the Share dialog shows the permanent address with Copy, picks an audience
//   by keyboard, adds and removes invited people, and turns the link off,
//   back on, and deletes it, keeping the same address until deleted.
const PUBLIC_ID = "PricePilotOpportunity1";
const token = "share-link-token-0123456789abcdefghij";
const evidence =
	process.env.TEDIX_SCREENSHOT_DIR ?? join(tmpdir(), "tedix-share-link");
await mkdir(evidence, { recursive: true });

const server = await startFixtureServer("/");
let browser: Browser | undefined;
const externalGuide = "https://guide.example.test/";
const shareDestination = `${server.origin}/s/PricePilotWorkspace001`;

async function fits(page: Page, label: string) {
	assert(
		await page.evaluate(
			() => document.documentElement.scrollWidth <= innerWidth + 1,
		),
		`${label}: no horizontal page overflow`,
	);
}

async function openGuestApp(page: Page, label: string) {
	await page.getByRole("textbox", { name: "Your name" }).fill("Maya");
	await page.getByRole("button", { name: "Open app", exact: true }).click();
	await page
		.locator("[data-guest-app]")
		.getByRole("heading", { name: "Opportunity cards" })
		.waitFor();
	await fits(page, label);
}

try {
	browser = await chromium.launch({
		headless: true,
		ignoreDefaultArgs: ["--disable-popup-blocking"],
	});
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
		await page.addInitScript(
			(mode) => localStorage.setItem("tedix-os-theme", mode),
			theme,
		);
		await page.route("**/*", (route) =>
			new URL(route.request().url()).origin === server.origin
				? route.continue()
				: route.abort("blockedbyclient"),
		);
		await context.route(externalGuide, (route) =>
			route.fulfill({ contentType: "text/html", body: "<h1>Guide</h1>" }),
		);
		await page.route("**/api/os-shared/app/open", async (route) => {
			const response = await route.fetch();
			const body = await response.json();
			body.app.client = `
for (const [label, url] of ${JSON.stringify([
				["Open guide", externalGuide],
				["Open shared workspace", shareDestination],
			])}) {
	const link = document.createElement("a");
	link.textContent = label;
	link.href = url;
	link.addEventListener("click", (event) => {
		event.preventDefault();
		return tedix.call("app.openLink", { url: link.href });
	});
	document.getElementById("app").append(link, document.createElement("br"));
}`;
			await route.fulfill({ response, json: body });
		});

		// The permanent address opens the app for someone with no account.
		await page.goto(`${server.origin}/s/${PUBLIC_ID}`);
		await openGuestApp(page, `${label} /s`);
		assert.match(
			new URL(page.url()).pathname,
			new RegExp(`^/s/${PUBLIC_ID}(/[a-z0-9-]+)?$`),
			`${label}: the page keeps its permanent address`,
		);
		// The guest bar names who shared it and offers managers Share.
		assert(
			(await page.locator("[data-shared-by]").textContent())?.includes(
				"Shared by",
			),
			`${label}: the page names who shared it`,
		);
		assert.equal(
			await page.locator("html").getAttribute("data-mode"),
			theme,
			`${label}: the page follows the device theme`,
		);
		assert(
			await page.evaluate(
				(id) => sessionStorage.getItem(`tedix.os.share.${id}`) !== null,
				PUBLIC_ID,
			),
			`${label}: the session is kept under the link id`,
		);
		await page.screenshot({ path: `${evidence}/${width}-${theme}-s.png` });
		// A reload is a bookmark: same address, same session, no new name.
		await page.reload();
		await page
			.locator("[data-guest-app]")
			.getByRole("heading", { name: "Opportunity cards" })
			.waitFor();

		// Links inside the app: outside pages open in a new tab with no opener,
		// a Tedix share link opens in the same tab.
		const guest = page
			.frameLocator('iframe[title="Opportunity cards"]')
			.frameLocator("iframe");
		const originalUrl = page.url();
		const [popup] = await Promise.all([
			context.waitForEvent("page", { timeout: 10_000 }),
			guest.getByRole("link", { name: "Open guide" }).click(),
		]);
		await popup.waitForURL(externalGuide);
		await popup.getByRole("heading", { name: "Guide" }).waitFor();
		assert.equal(await popup.evaluate(() => window.opener), null);
		assert.equal(await popup.evaluate(() => document.referrer), "");
		assert.equal(page.url(), originalUrl);
		await popup.close();

		await Promise.all([
			page.waitForURL(shareDestination, { timeout: 10_000 }),
			guest.getByRole("link", { name: "Open shared workspace" }).click(),
		]);
		assert.deepEqual(context.pages(), [page]);

		// An old link redeems once and moves to the permanent address.
		const old = await context.newPage();
		await old.goto(`${server.origin}/guest#token=${token}`);
		await old
			.locator("[data-guest-app]")
			.or(old.getByRole("textbox", { name: "Your name" }))
			.first()
			.waitFor();
		if (await old.getByRole("textbox", { name: "Your name" }).count())
			await openGuestApp(old, `${label} old`);
		assert.match(
			new URL(old.url()).pathname,
			new RegExp(`^/s/${PUBLIC_ID}(/[a-z0-9-]+)?$`),
			`${label}: an old link shows its permanent address`,
		);
		assert.equal(new URL(old.url()).hash, "");
		await old.close();

		// An unknown link explains itself and shows nothing.
		await page.goto(`${server.origin}/s/UnknownLinkUnknownLink`);
		await page.getByText("This link no longer opens anything").waitFor();
		assert.equal(await page.locator("iframe").count(), 0);
		await fits(page, `${label} unavailable`);
		await page.screenshot({
			path: `${evidence}/${width}-${theme}-unavailable.png`,
		});

		// The Share dialog for a file.
		await page.goto(`${server.origin}/outputs`);
		const card = page
			.locator(".output-grid-card:not([data-workspace-app])")
			.first();
		await card.waitFor();
		await card.getByRole("button", { name: /^More actions for / }).click();
		await page.getByRole("menuitem", { name: "Share…", exact: true }).click();
		const dialog = page.getByRole("dialog");
		await dialog.getByRole("heading", { name: "Share this file" }).waitFor();
		const current = dialog.locator("[data-share-link-current]");
		const create = dialog.getByRole("button", {
			name: "Create link",
			exact: true,
		});
		await current.or(create).first().waitFor();
		if ((await current.count()) === 0) {
			await dialog
				.getByRole("radio", { name: /^People in \S/, checked: true })
				.waitFor();
			await dialog.getByRole("radio", { name: "Anyone with the link" }).click();
			await create.click();
		}
		const address = current.locator("[data-share-url]");
		await address.waitFor();
		const url = (await address.textContent()) ?? "";
		assert.match(
			url,
			/^https?:\/\/[^/]+\/s\/[A-Za-z0-9]{22}\/[a-z0-9-]+$/,
			`${label}: the dialog shows the readable permanent address`,
		);
		await current.getByRole("button", { name: "Copy link" }).waitFor();

		// The audience can be picked by keyboard, and one line explains it.
		const access = dialog.getByRole("radiogroup", {
			name: "Who can open it",
		});
		assert.equal(
			await access.getByRole("radio").count(),
			3,
			`${label}: three audiences`,
		);
		const anyone = access.getByRole("radio", { name: "Anyone with the link" });
		await anyone.waitFor();
		await access.getByRole("radio", { name: /^People in \S/ }).waitFor();
		const explainer = dialog.locator("[data-share-explainer]");
		assert.match(
			(await explainer.textContent()) ?? "",
			/without signing in/,
			`${label}: one line explains an open link`,
		);
		await anyone.press("ArrowUp");
		await access
			.getByRole("radio", { name: "Only people you invite", checked: true })
			.waitFor();
		// Narrowing who can open it says who loses access and waits for a yes.
		const narrow = dialog.locator('[data-share-pending="access"]');
		await narrow.getByRole("button", { name: "Change access" }).click();
		await narrow.waitFor({ state: "hidden" });
		const invitees = dialog.locator("[data-share-invitees]");
		await invitees.waitFor();
		assert.equal(
			await address.textContent(),
			url,
			`${label}: changing access keeps the address`,
		);
		await invitees
			.getByLabel("Email address to invite")
			.fill("kai@example.test");
		await invitees.getByRole("button", { name: "Add", exact: true }).click();
		await invitees.getByText("kai@example.test").waitFor();
		assert.match(
			(await explainer.textContent()) ?? "",
			/Only the people you add/,
			`${label}: the line follows the choice`,
		);
		await fits(page, `${label} dialog`);
		await page.screenshot({
			path: `${evidence}/${width}-${theme}-dialog.png`,
		});
		await invitees
			.getByRole("button", { name: "Remove kai@example.test" })
			.click();
		await invitees
			.locator("[data-share-remove-invitee]")
			.getByRole("button", { name: "Remove", exact: true })
			.click();
		await invitees.getByText("Nobody yet").waitFor();

		await dialog.getByRole("button", { name: "Link options" }).click();
		await page.getByRole("menuitem", { name: "Turn off link" }).click();
		const confirm = dialog.locator('[data-share-pending="off"]');
		await confirm.waitFor();
		await page.screenshot({
			path: `${evidence}/${width}-${theme}-turn-off.png`,
		});
		await confirm.getByRole("button", { name: "Turn off link" }).click();
		// Off keeps the same address, struck through, with no Copy.
		await current.getByRole("button", { name: "Turn link back on" }).waitFor();
		assert.equal(
			await address.textContent(),
			url,
			`${label}: turning the link off keeps its address`,
		);
		assert.equal(
			await current.getByRole("button", { name: "Copy link" }).count(),
			0,
			`${label}: Copy is gone while the link is off`,
		);
		await page.screenshot({
			path: `${evidence}/${width}-${theme}-off.png`,
		});
		// Back on revives the same address — no new id.
		await current.getByRole("button", { name: "Turn link back on" }).click();
		await current.getByRole("button", { name: "Copy link" }).waitFor();
		assert.equal(
			await address.textContent(),
			url,
			`${label}: turning the link back on revives the same address`,
		);
		// Delete link is the permanent one: the address is gone for good.
		await dialog.getByRole("button", { name: "Link options" }).click();
		await page.getByRole("menuitem", { name: "Delete link" }).click();
		const remove = dialog.locator('[data-share-pending="delete"]');
		await remove.waitFor();
		await remove.getByRole("button", { name: "Delete link" }).click();
		await create.waitFor();
		assert.equal(
			await current.count(),
			0,
			`${label}: deleting the link removes the address`,
		);
		await fits(page, `${label} after turn off`);
		await context.close();
	}
	console.log(
		`Share link guest entry and lifecycle passed on phone; screenshots in ${evidence}`,
	);
} finally {
	await browser?.close();
	await server.stop();
}
