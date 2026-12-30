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
	const now = Date.now();
	const resetAt = now + 84 * 3600000;
	await page.clock.setFixedTime(now);
	let owner = true;
	await page.route("**/api/rpc/dispatcherHealth/list", async (route) => {
		const response = await route.fetch();
		const body = await response.json();
		body.json.data[0].duty.providers = [
			{
				id: "codex",
				name: "Codex",
				connected: true,
				pace: {
					usedPercent: 55,
					allowedPercent: 45,
					reservePercent: 18,
					ahead: true,
					resetsAt: new Date(resetAt).toISOString(),
				},
			},
			{
				id: "claudeAgent",
				name: "Claude",
				connected: true,
				planUsage: {
					source: "fixture",
					observedAt: now,
					windows: [
						{ name: "Session", usedPercent: 90, durationMinutes: 300, resetAt },
						{
							name: "Weekly",
							usedPercent: 55.04,
							durationMinutes: 10080,
							resetAt,
						},
					],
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

	const section = page.getByRole("region", { name: "Subscription pacing" });
	const chatgpt = section.getByRole("group", { name: "ChatGPT" });
	const claude = section.getByRole("group", { name: "Claude", exact: true });
	const slider = section.getByRole("slider");
	const save = section.getByRole("button", { name: "Save" });
	const cancel = section.getByRole("button", { name: "Cancel" });
	const checkWidth = async () => {
		assert.ok(
			await section.evaluate(
				(el) =>
					el.getBoundingClientRect().left >= 0 &&
					el.getBoundingClientRect().right <= innerWidth &&
					el.scrollWidth <= el.clientWidth,
			),
		);
	};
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
	const open = async () => {
		await page.goto(`${server.origin}/account/settings/routing`);
		await page.getByRole("tab", { name: "Preferences" }).click();
		await chatgpt.getByText("On pace", { exact: true }).waitFor();
		await claude.getByText("Ahead of pace", { exact: true }).waitFor();
		await chatgpt.getByText("Even pace 50% left", { exact: true }).waitFor();
		await chatgpt.getByText(/Resets in/).waitFor();
		await checkWidth();
	};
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
	policy.routing.paceReservePercentByOwner = { "fixture-owner": { codex: 25 } };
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
	assert.equal(await slider.count(), 0);
	await chatgpt
		.getByRole("button", { name: "Edit ChatGPT reserve" })
		.press("Enter");
	await checkWidth();
	assert.equal(
		await slider.getAttribute("aria-label"),
		"ChatGPT weekly starting reserve (%)",
	);
	assert.equal(await slider.inputValue(), "18");
	await chatgpt.getByText("Clef currently allows 45% used by now.").waitFor();
	await chatgpt.getByText(/Preview.*51% used by now/).waitFor();
	await slider.press("End");
	assert.equal(await slider.inputValue(), "100");
	await slider.press("Home");
	await chatgpt.getByText(/Preview.*Weekly pacing off.*93%/).waitFor();
	assert.equal(await slider.inputValue(), "0");
	assert.deepEqual((await read()).current.policy, policy);
	await cancel.click();
	assert.equal(await slider.inputValue(), "18");

	await claude.getByRole("button", { name: "Edit Claude reserve" }).click();
	assert.equal(await slider.count(), 1);
	assert.equal(await slider.inputValue(), "22");
	await claude.getByText(/Preview.*49% used by now/).waitFor();
	await slider.press("ArrowRight");
	assert.equal(await slider.inputValue(), "22.1");
	await claude.getByText("45% left this week").waitFor();
	assert.deepEqual((await read()).current.policy, policy);
	await save.click();
	await claude.getByText(/Saved Claude reserve/).waitFor();
	policy.routing.paceReservePercent.claudeAgent = 22.1;
	const saved = (await read()).current;
	assert.deepEqual(saved.policy, policy);

	await page.setViewportSize({ width: 375, height: 812 });
	await open();
	await chatgpt.getByRole("button", { name: "Edit ChatGPT reserve" }).tap();
	await checkWidth();
	assert.equal(await slider.inputValue(), "18");
	const track = chatgpt.locator('[data-slot="slider-track"]');
	await track.scrollIntoViewIfNeeded();
	const bounds = await track.boundingBox();
	assert.ok(bounds);
	const touch = await page.context().newCDPSession(page);
	const y = bounds.y + bounds.height / 2;
	await touch.send("Input.dispatchTouchEvent", {
		type: "touchStart",
		touchPoints: [{ x: bounds.x + bounds.width * 0.18, y }],
	});
	await touch.send("Input.dispatchTouchEvent", {
		type: "touchMove",
		touchPoints: [{ x: bounds.x + bounds.width * 0.3, y }],
	});
	await touch.send("Input.dispatchTouchEvent", {
		type: "touchEnd",
		touchPoints: [],
	});
	await touch.detach();
	assert.ok(Number(await slider.inputValue()) >= 28);
	await chatgpt.getByText(/Preview.*4[45]% used by now/).waitFor();
	await chatgpt.getByText("45% left this week").waitFor();
	assert.equal((await read()).current.revision, saved.revision);

	policy.routing.paceReservePercent.codex = 14;
	await write(saved.revision);
	await save.click();
	await chatgpt.getByText(/changed elsewhere/).waitFor();
	await chatgpt.getByText("Reserve 14%", { exact: true }).waitFor();
	assert.ok(await save.isDisabled());
	await cancel.click();
	assert.equal(await slider.inputValue(), "14");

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
	console.log("Subscription pacing passed at 1280px and 375px.");
} finally {
	await browser.close();
	await server.stop();
}
