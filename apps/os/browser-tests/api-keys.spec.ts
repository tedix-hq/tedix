import assert from "node:assert/strict";
import { chromium, type Browser, type Page } from "playwright";
import { startFixtureServer } from "./fixture-server";

// Journey: an admin manages API keys in an organization with 60 keys. The
// header counts all keys (not the 25-row page), the desktop table fits, the
// create dialog fits a short 960x650 screen, the 375px phone list walks pages
// through the URL's ?page=, and deleting a key refreshes the count. Deletion
// changes the fixture ledger, so this spec owns its server.

async function atPage(page: Page, n: number) {
	await page.waitForURL((url) => url.searchParams.get("page") === String(n), {
		timeout: 10_000,
	});
	const firstKey =
		n === 1 ? "CI/CD Pipeline" : `Service key ${(n - 1) * 25 + 1}`;
	await page
		.getByRole("button", {
			name: `API key actions for ${firstKey}`,
			exact: true,
		})
		.waitFor({ timeout: 10_000 });
}

let browser: Browser | undefined;
let server: Awaited<ReturnType<typeof startFixtureServer>> | undefined;
try {
	browser = await chromium.launch({ headless: true });
	const label = "375-dark";
	server = await startFixtureServer("/admin/api-keys", { shared: false });
	const page = await browser.newPage({
		viewport: { width: 1280, height: 900 },
		colorScheme: "dark",
	});
	await page.goto(`${server.origin}/admin/api-keys`);

	const section = page.locator('section[aria-labelledby="api-key-list-title"]');
	// The header counts the organization's keys, not the visible page.
	const title = page.locator("#api-key-list-title");
	await title.waitFor();
	assert.equal(await title.innerText(), "Keys (60)", label);

	assert.equal(await section.locator("table tbody tr").count(), 25);
	const desktopTableOverflow = await section
		.locator('[data-slot="table-container"]')
		.evaluate((element) => element.scrollWidth - element.clientWidth);
	assert.ok(
		desktopTableOverflow <= 0,
		`1280x900 desktop API key table must not overflow its container (overflow=${desktopTableOverflow}px)`,
	);
	await page.setViewportSize({ width: 960, height: 650 });
	await page.getByRole("button", { name: "Create key", exact: true }).click();
	const createDialog = page.getByRole("dialog", { name: "Create API key" });
	const nameField = await createDialog
		.getByRole("textbox", { name: "Name", exact: true })
		.boundingBox();
	const environment = await createDialog
		.getByRole("combobox", { name: "Environment" })
		.boundingBox();
	assert(
		nameField &&
			environment &&
			Math.abs(nameField.y - environment.y) <= 1 &&
			environment.x > nameField.x,
		"key identity fields share one aligned row",
	);
	const cancel = createDialog.getByRole("button", {
		name: "Cancel",
		exact: true,
	});
	const footerButton = await cancel.boundingBox();
	assert(
		footerButton && footerButton.y + footerButton.height <= 650,
		"Cancel fits on a short desktop display",
	);
	await cancel.click();
	await createDialog.waitFor({ state: "hidden" });

	await page.setViewportSize({ width: 375, height: 900 });
	const rows = section.locator('ul[aria-label="API keys"] > li');
	await rows.first().waitFor();
	assert.equal(await rows.count(), 25, `${label}: full first page`);
	const pageOneNames = await rows.allInnerTexts();

	const next = page.getByRole("button", { name: "Next page" });
	assert.equal(await next.isEnabled(), true, `${label}: Next enabled`);
	await next.click();
	await atPage(page, 2);
	assert.equal(await title.innerText(), "Keys (60)", `${label} page 2`);
	assert.notDeepEqual(
		await rows.allInnerTexts(),
		pageOneNames,
		`${label}: page two shows different keys`,
	);

	await next.click();
	await atPage(page, 3);
	assert.equal(await rows.count(), 10, `${label}: partial last page`);
	assert.equal(
		await next.isEnabled(),
		false,
		`${label}: Next disabled on last page`,
	);

	const previous = page.getByRole("button", { name: "Previous page" });
	await previous.click();
	await atPage(page, 2);
	await previous.click();
	await atPage(page, 1);
	assert.equal(
		await previous.isEnabled(),
		false,
		`${label}: Previous disabled on first page`,
	);

	// Delete refreshes the count and the list. "Service key 60" sorts
	// last in the fixture order, so it only renders on page three.
	await next.click();
	await atPage(page, 2);
	await next.click();
	await atPage(page, 3);
	await page
		.getByRole("button", {
			name: "API key actions for Service key 60",
		})
		.click();
	await page.getByRole("menuitem", { name: "Delete" }).click();
	await page.getByRole("button", { name: "Delete key", exact: true }).click();
	await page.locator("#api-key-list-title", { hasText: "Keys (59)" }).waitFor();
	assert.equal(await title.innerText(), "Keys (59)", label);

	const overflow = await page.evaluate(
		() => document.documentElement.scrollWidth - innerWidth,
	);
	assert.ok(overflow <= 1, `${label}: no horizontal overflow`);
	await page.close();
	console.log(
		"PASS: API keys count, ?page= navigation and delete refresh with desktop table and phone list",
	);
} finally {
	await browser?.close();
	await server?.stop();
}
