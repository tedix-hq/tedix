import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import type { OrganizationDomainSchema } from "@tedix/api-contract/schemas/organization-domains";
import { chromium } from "playwright";
import type { infer as Infer } from "zod";
import { startFixtureServer } from "./fixture-server";

// Journey: on a phone, an admin adds a custom domain, sees the TXT record to
// create, gets a clear message when the first verification fails, verifies on
// retry, and removes the domain after confirming, with the buttons usable and
// nothing scrolling sideways.
const evidence =
	process.env.TEDIX_SCREENSHOT_DIR ??
	new URL("../node_modules/.cache/organization-domain/", import.meta.url)
		.pathname;
await mkdir(evidence, { recursive: true });
const server = await startFixtureServer();
const browser = await chromium.launch({ headless: true });
try {
	const width = 375;
	const theme = "dark";
	const page = await browser.newPage({
		viewport: { width, height: 900 },
		colorScheme: theme,
		reducedMotion: "reduce",
	});
	const errors: string[] = [];
	page.on("pageerror", (error) => errors.push(error.message));
	let domain: Infer<typeof OrganizationDomainSchema> | null = null;
	let failVerification = true;
	const certificateName = "_acme-challenge.share.example.com";
	const certificateValues = ["first-token", "second-token"];
	await page.route("**/api/rpc/organizations/*CustomDomain*", async (route) => {
		const method = new URL(route.request().url()).pathname.split("/").at(-1);
		if (method === "beginCustomDomain")
			domain = {
				claimId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
				hostname: "share.example.com",
				status: "pending",
				txtName: "_tedix-os.share.example.com",
				txtValue: "a".repeat(64),
				cnameTarget: "domains.tedix.dev",
				expiresAt: "2027-01-01T00:00:00.000Z",
				validationRecords: [],
			};
		if (method === "verifyCustomDomain") {
			if (failVerification) {
				failVerification = false;
				return route.fulfill({
					status: 400,
					contentType: "application/json",
					body: JSON.stringify({
						json: {
							defined: true,
							code: "BAD_REQUEST",
							message:
								"TXT ownership record was not found. Check the record and try again.",
						},
					}),
				});
			}
			assert(domain);
			domain = domain.validationRecords.length
				? { ...domain, status: "active", validationRecords: [] }
				: {
						...domain,
						validationRecords: certificateValues.map((value) => ({
							type: "TXT",
							name: certificateName,
							value,
						})),
					};
		}
		if (method === "removeCustomDomain") domain = null;
		return route.fulfill({
			contentType: "application/json",
			body: JSON.stringify({
				json: method === "removeCustomDomain" ? { success: true } : domain,
			}),
		});
	});
	await page.goto(`${server.origin}/account/settings/workspace`);
	const app = page.getByRole("region", { name: "Organization domain" });
	await app
		.getByRole("textbox", { name: "Hostname" })
		.fill("share.example.com");
	await app.getByRole("button", { name: "Add domain", exact: true }).click();
	await app.getByText("_tedix-os.share.example.com", { exact: true }).waitFor();
	await app
		.getByText("share.example.com → domains.tedix.dev", { exact: true })
		.waitFor();
	await app.getByRole("button", { name: "Verify domain" }).click();
	await app
		.getByText(
			"TXT ownership record was not found. Check the record and try again.",
		)
		.waitFor()
		.catch(async (error) => {
			console.error(await app.innerText());
			await page.screenshot({
				path: `${evidence}/failure-${width}-${theme}.png`,
				fullPage: true,
			});
			throw error;
		});
	await app.getByRole("button", { name: "Verify domain" }).click();
	for (const value of certificateValues)
		await app.getByText(value, { exact: true }).waitFor();
	assert.equal(
		await app.getByText(`TXT · ${certificateName}`, { exact: true }).count(),
		2,
	);
	await app.getByRole("button", { name: "Verify domain" }).click();
	await app.getByText("Verified. Share links can use this hostname.").waitFor();
	const overflow = await page.evaluate(
		() => document.documentElement.scrollWidth > innerWidth,
	);
	assert.equal(overflow, false, `${width}/${theme}: horizontal overflow`);
	const remove = app.getByRole("button", { name: "Remove domain" });
	await remove.focus();
	assert(await remove.evaluate((el) => el === document.activeElement));
	const targets = await app.getByRole("button").evaluateAll((buttons) =>
		buttons.map((button) => ({
			width: button.getBoundingClientRect().width,
			height: button.getBoundingClientRect().height,
		})),
	);
	assert(targets.every((r) => r.width >= 24 && r.height >= 24));
	await app.scrollIntoViewIfNeeded();
	await page.screenshot({
		path: `${evidence}/${width}-${theme}.png`,
		fullPage: true,
	});
	await remove.click();
	const confirmDialog = page.getByRole("alertdialog");
	await confirmDialog.waitFor();
	await confirmDialog.getByRole("button", { name: "Remove domain" }).click();
	await app.getByRole("textbox", { name: "Hostname" }).waitFor();
	assert.deepEqual(errors, []);
	await page.close();
	console.log(
		`PASS: add, TXT failure, verify, remove, focus, targets and overflow on a phone; screenshots ${evidence}`,
	);
} finally {
	await browser.close();
	await server.stop();
}
