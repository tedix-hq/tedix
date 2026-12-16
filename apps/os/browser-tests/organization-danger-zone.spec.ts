import assert from "node:assert/strict";
import { chromium, type Page } from "playwright";
import { startFixtureServer } from "./fixture-server";

// Journey: the sample organization's owner opens Settings and the owner-only
// danger zone. Proof covers the rendered warnings and the retirement
// confirmation copy, the conditional "Organization override" badge, and that a
// non-owner never sees the danger zone. It runs on the isolated fixture lane
// with sample data: no real session, no sign-in, and the retirement is never
// confirmed (an `organizations.delete` call fails the run).

// The local step-up dialog only exists in a local-demo build.
process.env.TEDIX_BUILD_LOCAL_DEMO_ENABLED = "true";
const server = await startFixtureServer("/", { shared: false });
const browser = await chromium.launch({ headless: true });

type ContextPatch = { role?: string; crossTenantOverrideActive?: boolean };

async function openPage(patch: ContextPatch = {}) {
	const page = await browser.newPage({
		viewport: { width: 1280, height: 1000 },
	});
	const deleteCalls: string[] = [];
	await page.route("**/api/rpc/organizations/delete", (route) => {
		deleteCalls.push(route.request().url());
		return route.abort();
	});
	await page.route("**/api/rpc/userSettings/getContext", async (route) => {
		const response = await route.fetch();
		const body = await response.json();
		Object.assign(body.json.authority, patch);
		await route.fulfill({ response, json: body });
	});
	return { page, deleteCalls };
}

async function retirementSteps(page: Page) {
	const danger = page.locator("#organization-danger");
	await danger.getByText("Danger zone", { exact: true }).waitFor();
	const card = await danger.innerText();
	assert.match(card, /Danger zone/);
	for (const warning of [
		"All apps will be disabled",
		"All team members will lose access",
		"All tedis will be retired and their memory retained",
		"Active subscriptions will be cancelled",
	])
		assert.ok(card.includes(warning), `danger zone lists: ${warning}`);

	await danger.getByRole("button", { name: "Retire organization" }).click();
	const stepUp = page.getByRole("alertdialog");
	await stepUp.getByText("Continue to organization deletion?").waitFor();
	await stepUp.getByRole("button", { name: "Cancel" }).click();
	await stepUp.waitFor({ state: "hidden" });

	await danger.getByRole("button", { name: "Retire organization" }).click();
	await stepUp.getByRole("button", { name: "Confirm" }).click();
	const confirm = page.getByRole("alertdialog", {
		name: "Retire organization?",
	});
	await confirm.waitFor();
	assert.match(
		await confirm.innerText(),
		/Everyone will lose access to this organization\. Tedix will disable its apps and retire its tedis, but keep their saved memory\./,
	);
	const retire = confirm.getByRole("button", { name: "Retire organization" });
	const name = confirm.getByRole("textbox", { name: /Type .+ to confirm/ });
	const expected = (await name.getAttribute("placeholder"))!;
	assert.ok(expected, "the dialog names the organization to type");
	assert.equal(await retire.isDisabled(), true, "disabled until a name");
	await name.fill(`${expected} copy`);
	assert.equal(await retire.isDisabled(), true, "disabled for a wrong name");
	await name.fill(expected);
	assert.equal(await retire.isDisabled(), false, "enabled for the exact name");
	await confirm.getByRole("button", { name: "Cancel" }).click();
	await confirm.waitFor({ state: "hidden" });
}

try {
	{
		// Owner, no override: warnings and both dialogs, nothing retired.
		const { page, deleteCalls } = await openPage();
		await page.goto(`${server.origin}/admin/organization#organization-danger`);
		await retirementSteps(page);
		assert.deepEqual(deleteCalls, [], "the organization was not retired");
		await page.close();
	}
	for (const override of [false, true]) {
		const { page } = await openPage({ crossTenantOverrideActive: override });
		await page.goto(`${server.origin}/account/settings/workspace`);
		await page.getByText("Organization details", { exact: true }).waitFor();
		await page.getByText("owner", { exact: true }).waitFor();
		const badge = page.getByText("Organization override", { exact: true });
		assert.equal(
			await badge.count(),
			override ? 1 : 0,
			`override badge ${override ? "shown" : "hidden"} when override is ${override}`,
		);
		await page.close();
	}
	{
		// A non-owner member gets neither the section nor its navigation link.
		const { page } = await openPage({ role: "member" });
		await page.goto(`${server.origin}/admin/organization`);
		await page.getByRole("heading", { name: "Organization profile" }).waitFor();
		assert.equal(await page.locator("#organization-danger").count(), 0);
		assert.equal(await page.getByText("Retire organization").count(), 0);
		await page.close();
	}
	console.log("organization danger zone: PASS");
} finally {
	await browser.close();
	await server.stop();
}
