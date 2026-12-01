import { waitForFixtureServer } from "../dev/fixture-server-readiness";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { chromium, type Browser, type Page } from "playwright";

const probe = createServer();
await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
const address = probe.address();
assert(address && typeof address !== "string");
const port = String(address.port);
await new Promise<void>((resolve, reject) =>
	probe.close((error) => (error ? reject(error) : resolve())),
);
const origin = `http://127.0.0.1:${port}`;
const server = Bun.spawn(
	[
		"../../node_modules/.bin/vp",
		"dev",
		"--port",
		port,
		"--strictPort",
		"--host",
		"127.0.0.1",
	],
	{
		cwd: new URL("../", import.meta.url).pathname,
		stdout: "ignore",
		stderr: "inherit",
		detached: true,
		// The classic pack carries a conversation with messages.
		env: { ...process.env, TEDIX_OS_FIXTURE_PACK: "classic" },
	},
);
const shots = process.env.CHAT_COMPOSER_SHOTS;
const thread = "/chat?conversation=00000060-0000-4000-8000-000000000001";

function composer(page: Page) {
	return page.getByRole("combobox", { name: "Message", exact: true });
}

const STUB_SKILLS = Array.from({ length: 8 }, (_, index) => ({
	id: `skill-${index + 1}`,
	organizationId: "org-fixture",
	title: `Operational runbook ${index + 1}`,
	slug: `runbook-${index + 1}`,
	summary:
		"Step-by-step procedure for checking service health, logs, and rollback posture.",
	content: "…",
	tediId: null,
	visibility: "org",
	lifecycleState: "active",
	paceLayer: "differentiation",
	successCount: 0,
	failureCount: 0,
	revision: 1,
}));

async function assertSkillPickerGeometry(
	page: Page,
	viewport: { width: number; height: number },
	composerSelector: string,
) {
	const picker = page.locator('[data-slot="skill-picker"]');
	await picker.waitFor({ state: "visible" });
	const geometry = await picker.evaluate((element, selector) => {
		const popup = element.closest<HTMLElement>('[data-kumo-part="popup"]')!;
		const rect = popup.getBoundingClientRect();
		const style = getComputedStyle(popup);
		const listbox = element.querySelector<HTMLElement>('[role="listbox"]');
		const scroller =
			listbox && getComputedStyle(listbox).overflowY === "auto"
				? listbox
				: popup;
		const positioner = popup.closest('[role="presentation"]')!;
		return {
			portaledOutsideComposer: !element.closest(selector),
			left: rect.left,
			right: rect.right,
			top: rect.top,
			bottom: rect.bottom,
			height: rect.height,
			availableHeight: parseFloat(style.getPropertyValue("--available-height")),
			overflowY: getComputedStyle(scroller).overflowY,
			scrollHeight: scroller.scrollHeight,
			clientHeight: scroller.clientHeight,
			zIndex: getComputedStyle(positioner).zIndex,
		};
	}, composerSelector);
	assert.equal(
		geometry.portaledOutsideComposer,
		true,
		`picker should portal outside ${composerSelector}: ${JSON.stringify(geometry)}`,
	);
	assert.equal(geometry.zIndex, "200", JSON.stringify(geometry));
	assert.equal(geometry.overflowY, "auto", JSON.stringify(geometry));
	assert(
		geometry.left >= 0 && geometry.right <= viewport.width,
		`horizontal fit at ${viewport.width}x${viewport.height}: ${JSON.stringify(geometry)}`,
	);
	assert(
		geometry.top >= 0 && geometry.bottom <= viewport.height,
		`vertical fit at ${viewport.width}x${viewport.height}: ${JSON.stringify(geometry)}`,
	);
	assert(
		Number.isFinite(geometry.availableHeight) &&
			geometry.availableHeight > 0 &&
			geometry.height <= geometry.availableHeight + 1,
		`available-height clamp at ${viewport.width}x${viewport.height}: ${JSON.stringify(geometry)}`,
	);
	if (viewport.height <= 480) {
		assert(
			geometry.scrollHeight > geometry.clientHeight,
			`expected scrollable clamp on short viewport ${viewport.width}x${viewport.height}: ${JSON.stringify(geometry)}`,
		);
	}
	return picker;
}

let browser: Browser | undefined;
try {
	await waitForFixtureServer(origin, { server });
	browser = await chromium.launch({ headless: true });
	for (const width of [1280, 375]) {
		const page = await browser.newPage({
			viewport: { width, height: 812 },
			hasTouch: width < 1280,
		});

		await page.route("**/api/rpc/apps/listComposerCommands**", (route) =>
			route.fulfill({
				json: {
					json: {
						commands: [
							{
								command: "/sample.send_message",
								description: "Send a prepared update.",
								instruction:
									"Use the app tool sample.send_message for this request. Follow the existing approval policy before making changes.",
							},
						],
					},
				},
			}),
		);
		// A new chat runs in the person's private workspace with the
		// organization chat's own box (0d286fef9), not the Home composer.
		await page.goto(`${origin}/chat`);
		const fresh = page.getByRole("textbox", {
			name: "Message Tedix",
			exact: true,
		});
		await fresh.waitFor();
		assert.equal(
			await fresh.getAttribute("placeholder"),
			"Ask a question or hand off a task…",
			`new conversation placeholder at ${width}px`,
		);
		// With no tedi picked, the workspace's own agent replies. The choice
		// sits behind the composer's settings gear.
		const settings = page.getByRole("button", {
			name: "Chat settings",
			exact: true,
		});
		await settings.click();
		const agent = page.getByRole("combobox", {
			name: "Replying agent",
			exact: true,
		});
		assert.equal(await agent.innerText(), "Workspace agent");
		await settings.click();
		await agent.waitFor({ state: "hidden" });
		assert.equal(await page.getByRole("menu").count(), 0);

		// Starters: one line each, inside the page, and a pick fills the box.
		const starters = page.locator(".workspace-chat-empty button");
		assert.equal(await starters.count(), 3);
		for (const starter of await starters.all()) {
			assert(
				await starter.evaluate(
					(el) =>
						el.scrollWidth <= el.clientWidth &&
						el.getBoundingClientRect().right <= innerWidth,
				),
				`${await starter.innerText()} fits at ${width}px`,
			);
		}
		if (shots)
			await page.screenshot({ path: `${shots}/new-chat-${width}.png` });
		await starters.nth(0).click();
		assert.equal(await fresh.inputValue(), "Plan my week: ");

		await page.goto(`${origin}${thread}`);
		await page.getByText("Two of the four flagged", { exact: false }).waitFor();
		assert.equal(
			await composer(page).getAttribute("placeholder"),
			"Ask a follow-up…",
			`open thread placeholder at ${width}px`,
		);

		const options = page.getByRole("button", {
			name: "Composer options",
			exact: true,
		});
		if (width === 1280) {
			await composer(page).fill("Keep my draft");
			await options.press("ArrowDown");
			const menu = page.getByRole("menu");
			await menu.waitFor();
			await page.waitForFunction(
				() => document.activeElement?.getAttribute("role") === "menuitem",
			);
			await page.keyboard.press("Escape");
			await menu.waitFor({ state: "hidden" });
			assert(await options.evaluate((el) => el === document.activeElement));
		}
		await options.click();
		for (const command of [
			"/summarize",
			"/delegate",
			"/investigate",
			"/read",
			"/sample.send_message",
		]) {
			await page
				.getByRole("menuitem")
				.filter({ has: page.getByText(command, { exact: true }) })
				.waitFor();
		}
		await page
			.getByRole("menuitem")
			.filter({ has: page.getByText("/sample.send_message", { exact: true }) })
			.click();
		const draft = await composer(page).inputValue();
		assert(draft.includes("sample.send_message"));
		if (width === 1280) assert(draft.includes("Keep my draft"));
		await page.close();
		console.log(`PASS chat composer ${width}px`);
	}

	// Verify ChatSkillPicker portal positioning, available-height clamping,
	// composer focus retention, and Escape / outside-press dismissal at
	// desktop (1280x800) and keyboard-constrained phone (390x360) viewports.
	for (const viewport of [
		{ width: 1280, height: 800 },
		{ width: 390, height: 360 },
	]) {
		const page = await browser.newPage({
			viewport,
			hasTouch: viewport.width < 1280,
		});
		await page.route("**/api/rpc/skills/listByOrg**", (route) =>
			route.fulfill({
				json: { json: { entries: STUB_SKILLS, total: STUB_SKILLS.length } },
			}),
		);

		// 1. Open thread (ChatThread composer): slash-triggered + searchable picker.
		await page.goto(`${origin}${thread}`);
		await page.getByText("Two of the four flagged", { exact: false }).waitFor();
		const box = composer(page);
		await box.click();
		await box.fill("/");
		const picker = await assertSkillPickerGeometry(
			page,
			viewport,
			'[data-slot="chat-composer"]',
		);
		assert.equal(
			await box.evaluate((el) => document.activeElement === el),
			true,
			`composer keeps focus on slash trigger at ${viewport.width}x${viewport.height}`,
		);
		// Clicking inside the composer textarea keeps the slash picker open.
		await box.click();
		assert.equal(await picker.isVisible(), true);
		// Escape dismisses and preserves composer focus.
		await page.keyboard.press("Escape");
		await picker.waitFor({ state: "hidden" });
		assert.equal(
			await box.evaluate((el) => document.activeElement === el),
			true,
			`Escape keeps composer focus at ${viewport.width}x${viewport.height}`,
		);
		// Outside press dismisses.
		await box.fill("");
		await box.fill("/");
		await picker.waitFor({ state: "visible" });
		await page.mouse.click(4, 4);
		await picker.waitFor({ state: "hidden" });

		// Searchable mode via Composer options menu: focuses search, Escape returns focus to composer, outside click dismisses.
		await box.fill("");
		const options = page.getByRole("button", {
			name: "Composer options",
			exact: true,
		});
		await options.click();
		await page.getByRole("menuitem", { name: "Use a skill…" }).click();
		await assertSkillPickerGeometry(
			page,
			viewport,
			'[data-slot="chat-composer"]',
		);
		const searchInput = page.getByRole("combobox", { name: "Search skills" });
		await searchInput.waitFor({ state: "visible" });
		await page.waitForFunction(
			() =>
				document.activeElement?.getAttribute("aria-label") === "Search skills",
		);
		await page.keyboard.press("Escape");
		await picker.waitFor({ state: "hidden" });
		assert.equal(
			await box.evaluate((el) => document.activeElement === el),
			true,
			`searchable picker Escape returns focus to composer at ${viewport.width}x${viewport.height}`,
		);
		await options.click();
		await page.getByRole("menuitem", { name: "Use a skill…" }).click();
		await picker.waitFor({ state: "visible" });
		await box.click();
		await picker.waitFor({ state: "hidden" });

		// 2. New chat (WorkspaceChat composer): slash-triggered picker fit and dismiss.
		await page.goto(`${origin}/chat`);
		const fresh = page.getByRole("textbox", {
			name: "Message Tedix",
			exact: true,
		});
		await fresh.waitFor();
		await fresh.click();
		await fresh.fill("/");
		const wsPicker = await assertSkillPickerGeometry(
			page,
			viewport,
			".workspace-chat-composer",
		);
		assert.equal(
			await fresh.evaluate((el) => document.activeElement === el),
			true,
			`workspace composer keeps focus on slash trigger at ${viewport.width}x${viewport.height}`,
		);
		await page.keyboard.press("Escape");
		await wsPicker.waitFor({ state: "hidden" });
		assert.equal(
			await fresh.evaluate((el) => document.activeElement === el),
			true,
			`workspace composer Escape keeps focus at ${viewport.width}x${viewport.height}`,
		);
		await fresh.fill("");
		await fresh.fill("/");
		await wsPicker.waitFor({ state: "visible" });
		await page.mouse.click(4, 4);
		await wsPicker.waitFor({ state: "hidden" });

		await page.close();
		console.log(`PASS skill picker ${viewport.width}x${viewport.height}`);
	}
} finally {
	await browser?.close();
	try {
		process.kill(-server.pid, "SIGTERM");
	} catch {
		server.kill();
	}
}
