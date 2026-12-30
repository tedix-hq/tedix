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
	let admin = false;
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
			{
				id: "claudeAgent",
				executor: "claude-code",
				name: "Claude Code",
				connected: true,
				pace: {
					usedPercent: 35,
					allowedPercent: 50,
					reservePercent: 15,
					ahead: false,
					resetsAt: new Date(resetAt).toISOString(),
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
	await page.route("**/api/rpc/userSettings/getContext", async (route) => {
		const response = await route.fetch();
		const body = await response.json();
		body.json.authority.role = owner ? "owner" : admin ? "admin" : "member";
		await route.fulfill({ response, json: body });
	});

	const section = page.getByRole("region", {
		name: "Subscription pacing",
		exact: true,
	});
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
	// Sample painted pixels so a transparent marker cannot pass on layout alone.
	const checkMarker = async (
		subscription: string,
		filled: boolean,
		theme: string,
	) => {
		const row = section.getByRole("group", { name: subscription, exact: true });
		const marker = row.locator("[data-even-pace-marker]");
		const bar = marker.locator("xpath=..");
		const position = await marker.evaluate((el) => {
			const bounds = el.getBoundingClientRect();
			const track = el.parentElement!.getBoundingClientRect();
			const fill = el.previousElementSibling!.getBoundingClientRect();
			return {
				x: bounds.left + bounds.width / 2 - track.left,
				width: track.width,
				filled: fill.right > bounds.right,
			};
		});
		assert.equal(position.filled, filled);
		assert.ok(Math.abs(position.x - position.width / 2) < 1);
		const png = await bar.screenshot({ scale: "css", animations: "disabled" });
		const result = await page.evaluate(
			async ({ image, position }) => {
				const img = new Image();
				img.src = image;
				await img.decode();
				const canvas = document.createElement("canvas");
				canvas.width = img.width;
				canvas.height = img.height;
				const ctx = canvas.getContext("2d")!;
				ctx.drawImage(img, 0, 0);
				const x = Math.floor((position.x / position.width) * img.width);
				const y = Math.floor(img.height / 2);
				const luminance = (pixelX: number) => {
					const [r, g, b] = Array.from(
						ctx.getImageData(pixelX, y, 1, 1).data,
					).map((byte) => {
						const value = byte / 255;
						return value <= 0.04045
							? value / 12.92
							: ((value + 0.055) / 1.055) ** 2.4;
					});
					return 0.2126 * r + 0.7152 * g + 0.0722 * b;
				};
				const contrast = (a: number, b: number) =>
					(Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
				const mark = luminance(x);
				return {
					bar: contrast(mark, luminance(x + 5)),
					outline: Math.max(
						contrast(mark, luminance(x - 2)),
						contrast(mark, luminance(x + 2)),
					),
				};
			},
			{ image: `data:image/png;base64,${png.toString("base64")}`, position },
		);
		assert.ok(
			result.bar >= 3 || (result.bar > 1.05 && result.outline >= 3),
			`${theme} ${subscription} pace marker contrast: ${JSON.stringify(result)}`,
		);
	};
	const checkMarkerThemes = async () => {
		for (const theme of ["light", "dark"] as const) {
			await page.emulateMedia({ colorScheme: theme });
			await page.locator(`html[data-mode="${theme}"]`).waitFor();
			await checkMarker("ChatGPT", false, theme);
			await checkMarker("Claude Code", true, theme);
		}
		await page.emulateMedia({ colorScheme: "light" });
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
	const keyboardTarget = page.locator("#subscription-pacing:focus-visible");
	await keyboardTarget.waitFor();
	assert.ok(
		await keyboardTarget.evaluate((el) => {
			const style = getComputedStyle(el);
			return (
				style.outlineStyle !== "none" && parseFloat(style.outlineWidth) > 0
			);
		}),
	);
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
	await checkMarkerThemes();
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
	await checkMarkerThemes();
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
	admin = true;
	for (const [width, height] of [
		[1280, 920],
		[375, 812],
	]) {
		await page.setViewportSize({ width, height });
		await page.clock.setFixedTime(now);
		await open();
		const endControl = section.getByLabel("End time (local)");
		const endInput = (await endControl.inputValue()).replace(/T.*/, "T06:45");
		await endControl.fill(endInput);
		const endsAt = new Date(endInput);
		const before = (await read()).current;
		await chatgpt.getByText("Estimated routing pace: up to 53% used").waitFor();
		await section.getByRole("button", { name: "Use more until then" }).click();
		await section.getByText(/Extra usage is on until/).waitFor();
		await chatgpt.getByText("Estimated routing pace: up to 68% used").waitFor();
		await chatgpt.getByText("Reserve 14%", { exact: true }).waitFor();
		await checkWidth();
		assert.deepEqual((await read()).current.policy, {
			...before.policy,
			routing: {
				...before.policy.routing,
				temporaryPaceLead: { extraPercent: 15, endsAt: endsAt.toISOString() },
			},
		});
		assert.equal(
			await section.getByRole("button", { name: /Edit reserve/ }).count(),
			0,
		);
		if (width === 1280) {
			const revision = (await read()).current.revision;
			await page.clock.setFixedTime(endsAt);
			await section
				.getByRole("button", { name: "Use more until then" })
				.waitFor();
			const hoursLeft = (resetAt - endsAt.getTime()) / 3_600_000;
			const expected = Math.round((10 + 86 * (1 - hoursLeft / 168)) * 10) / 10;
			await chatgpt
				.getByText(`Estimated routing pace: up to ${expected}% used`)
				.waitFor();
			assert.equal((await read()).current.revision, revision);
			// Keep the expired state when returning to the starting clock for the narrow check.
			policy.routing.temporaryPaceLead = null;
			await write(revision);
		} else {
			await section.getByRole("button", { name: "End extra usage" }).click();
			await chatgpt
				.getByText("Estimated routing pace: up to 53% used")
				.waitFor();
		}
	}
	admin = false;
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
	console.log(
		"Subscription pacing passed at 1280px and 375px, including filled and empty marker pixels in light and dark.",
	);
} finally {
	await browser.close();
	await server.stop();
}
