import assert from "node:assert/strict";
import { chromium } from "playwright";
import { startFixtureServer } from "./fixture-server";

const server = await startFixtureServer("/", { shared: false });
const browser = await chromium.launch();
try {
	const page = await browser.newPage({
		viewport: { width: 1280, height: 920 },
		hasTouch: true,
	});
	let owner = true;
	await page.route("**/api/rpc/dispatcherHealth/list", async (route) => {
		const response = await route.fetch();
		const body = await response.json();
		if (owner)
			body.json.data[0].duty.providers = [
				{
					id: "codex",
					name: "Codex",
					connected: true,
					pace: {
						usedPercent: 40,
						allowedPercent: 45,
						reservePercent: 18,
						ahead: false,
						resetsAt: new Date(Date.now() + 84 * 3600000).toISOString(),
					},
				},
			];
		await route.fulfill({ response, json: body });
	});
	await page.route("**/api/rpc/routingMode/get", async (route) => {
		const response = await route.fetch();
		const body = await response.json();
		body.json.canEdit = owner;
		await route.fulfill({ response, json: body });
	});
	const open = async () => {
		await page.goto(`${server.origin}/account/settings/routing`);
		await page.getByRole("tab", { name: "Preferences" }).click();
		await section.waitFor();
		await section
			.getByText(
				owner
					? /Even pace: 50% left/
					: /Weekly usage and even pace unavailable/,
			)
			.waitFor();
		if (owner)
			assert.match(
				await section.innerText(),
				/60% left.*Resets in.*50% left\s+Clef allows up to 45%/,
			);
		assert.ok(
			await section.evaluate(
				(el) =>
					el.getBoundingClientRect().left >= 0 &&
					el.getBoundingClientRect().right <= innerWidth &&
					el.scrollWidth <= el.clientWidth,
			),
		);
	};
	const section = page.locator('[aria-label="Subscription pacing"]');
	const checkJump = async () => {
		await page.waitForURL("**/account/settings/routing#subscription-pacing");
		await section.waitFor();
		await page.locator("#subscription-pacing:focus").waitFor();
		assert.ok(
			await section.evaluate((el) => {
				const rect = el.getBoundingClientRect();
				return (
					rect.top >= 0 && rect.top < innerHeight && rect.right <= innerWidth
				);
			}),
		);
	};
	const field = section.getByRole("spinbutton", {
		name: "Weekly starting reserve (%)",
	});
	const save = section.getByRole("button", { name: "Save" });
	const cancel = section.getByRole("button", { name: "Cancel" });
	const read = async () =>
		(
			await (
				await page.request.post(
					`${server.origin}/api/rpc/dispatcherHealth/getRunnerPolicy`,
					{ data: { json: {} } },
				)
			).json()
		).json;
	const initial = await read();
	const policy = initial.current?.policy ?? initial.inherited;
	policy.routing.nearLimitPercentByExecutor = { codex: 7 };
	policy.routing.paceReservePercent = { codex: 18, claudeAgent: 22 };
	const write = async (expectedRevision: number) => {
		const response = await page.request.post(
			`${server.origin}/api/rpc/dispatcherHealth/setRunnerPolicy`,
			{
				data: {
					json: { expectedRevision, policy, reason: "Fixture owner edit" },
				},
			},
		);
		assert.ok(response.ok());
	};
	await write(initial.current?.revision ?? 0);
	await page.goto(`${server.origin}/account/settings/routing`);
	const rules = page.getByRole("tab", { name: "Rules", selected: true });
	await rules.waitFor();
	await page.keyboard.press("Control+k");
	const palette = page.getByRole("dialog", { name: "Quick search" });
	await palette.getByRole("combobox").fill("ChatGPT reserve");
	await palette.getByRole("option", { name: /Subscription pacing/ }).waitFor();
	await page.keyboard.press("Enter");
	await checkJump();
	await page.goBack();
	await rules.waitFor();
	await page.goto(
		`${server.origin}/account/settings/routing#subscription-pacing`,
	);
	await page.reload();
	await checkJump();
	await page.getByRole("tab", { name: "Rules" }).click();
	await rules.waitFor();
	assert.equal(new URL(page.url()).hash, "");
	await open();
	assert.equal(await field.inputValue(), "18");
	await field.fill("101");
	assert.ok(await save.isDisabled());
	await cancel.click();
	assert.equal(await field.inputValue(), "18");
	await field.fill("12.5");
	await save.click();
	await section.getByText(/Saved ChatGPT/).waitFor();
	policy.routing.paceReservePercent.codex = 12.5;
	const saved = (await read()).current;
	assert.deepEqual(saved.policy, policy);
	await page.setViewportSize({ width: 375, height: 812 });
	await open();
	assert.equal(await field.inputValue(), "12.5");
	await field.fill("10");
	policy.routing.paceReservePercent.codex = 14;
	await write(saved.revision);
	await save.click();
	await section.getByText(/changed elsewhere/).waitFor();
	await section.getByText(/Starting reserve: 14%/).waitFor();
	assert.ok(await save.isDisabled());
	await cancel.click();
	assert.equal(await field.inputValue(), "14");
	owner = false;
	await page.goto(`${server.origin}/account/settings/routing`);
	await rules.waitFor();
	await page.locator("[data-settings-menu]").tap();
	const search = page.getByLabel("Search settings");
	await search.fill("weekly limits");
	const result = page.getByRole("link", { name: "Subscription pacing" });
	await result.waitFor();
	await search.fill("Codex pacing");
	await result.tap();
	await checkJump();
	await section.getByText(/Only an organization owner/).waitFor();
	assert.equal(await section.locator("input,button").count(), 0);
	assert.deepEqual((await read()).current.policy, policy);
} finally {
	await browser.close();
	await server.stop();
}
