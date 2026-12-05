import { waitForFixtureServer } from "../dev/fixture-server-readiness";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { chromium, type Browser, type Page } from "playwright";

// Journey: someone starts a new chat and opens an existing Home thread; the
// welcome and starters fit at desktop and phone width, the agent picker names
// the replying agent, the options menu works from the keyboard, and the skill
// picker stays in view while the composer keeps focus.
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
		const phone = width < 1280;
		const page = await browser.newPage({
			viewport: { width, height: 812 },
			hasTouch: phone,
		});

		// A new chat runs in the person's private workspace with the
		// organization chat's own box (0d286fef9), not the Home composer.
		await page.goto(`${origin}/chat`);
		const fresh = page.getByRole("textbox", {
			name: "Message Tedix",
			exact: true,
		});
		await fresh.waitFor();

		const welcome = page.locator(".workspace-chat-empty");
		await welcome
			.getByRole("heading", {
				name: "Ask a question, or ask for a doc, sheet or deck.",
			})
			.waitFor();
		const layout = await welcome.evaluate((element) => {
			const { borderStyle } = getComputedStyle(element);
			const transcript = element.parentElement!;
			const thread = transcript.getBoundingClientRect();
			const { paddingTop, paddingBottom } = getComputedStyle(transcript);
			const threadCenter =
				(thread.top +
					parseFloat(paddingTop) +
					thread.bottom -
					parseFloat(paddingBottom)) /
				2;
			const heading = element.querySelector("h2")!.getBoundingClientRect();
			const buttons = Array.from(element.querySelectorAll("button"));
			const contentBottom = Math.max(
				...buttons.map((button) => button.getBoundingClientRect().bottom),
			);
			return {
				borderStyle,
				height: element.getBoundingClientRect().height,
				threadHeight: thread.height,
				contentCenterOffset: (heading.top + contentBottom) / 2 - threadCenter,
			};
		});
		assert.equal(
			layout.borderStyle,
			"none",
			`${width}px: ${JSON.stringify(layout)}`,
		);
		assert(
			Math.abs(layout.contentCenterOffset) <= 1,
			`${width}px: ${JSON.stringify(layout)}`,
		);

		// Starters: one line each and inside the page at both widths.
		const starters = welcome.getByRole("button");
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
		for (const [label, text] of [
			["Plan my week", "Plan my week: "],
			["Draft an email…", "Draft an email to "],
			["Make a sheet to track…", "Make a sheet to track "],
		]) {
			const starter = welcome.getByRole("button", { name: label, exact: true });
			if (phone) await starter.tap();
			else await starter.press("Enter");
			assert.equal(await fresh.inputValue(), text);
			assert(
				await fresh.evaluate((element) => element === document.activeElement),
			);
		}
		if (phone) {
			await page.close();
			console.log(`PASS new chat welcome and starters ${width}px`);
			continue;
		}

		assert.equal(
			await fresh.getAttribute("placeholder"),
			"Ask a question or hand off a task…",
		);
		// With no tedi picked, the workspace's own agent replies. The choice
		// sits on the composer's agent button.
		const agent = page.getByRole("button", {
			name: "Send to Workspace agent",
			exact: true,
		});
		assert.equal(await agent.innerText(), "Workspace agent");
		await agent.click();
		const agents = page.getByRole("menu");
		await agents
			.getByRole("menuitem", { name: "Workspace agent", exact: true })
			.waitFor();
		await page.keyboard.press("Escape");
		await agents.waitFor({ state: "hidden" });

		// An open Home thread: the options menu opens from the keyboard and
		// Escape hands focus back without touching the draft. Its command list
		// is covered by src/components/chat-thread.test.tsx.
		await page.goto(`${origin}${thread}`);
		await page.getByText("Two of the four flagged", { exact: false }).waitFor();
		assert.equal(
			await composer(page).getAttribute("placeholder"),
			"Ask a follow-up…",
		);
		const options = page.getByRole("button", {
			name: "Composer options",
			exact: true,
		});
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
		assert.equal(await composer(page).inputValue(), "Keep my draft");
		await page.close();
		console.log(`PASS chat composer ${width}px`);
	}

	// Skill picker: portal positioning, available-height clamping, composer
	// focus retention, and Escape / outside-press dismissal at desktop
	// (1280x800) and a keyboard-constrained phone (390x360), whose short
	// viewport forces the scrollable clamp.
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
		if (viewport.width >= 768) {
			const workspace = page.getByRole("button", { name: "Workspace: Chats" });
			await fresh.fill("Draft before choosing a workspace");
			await workspace.click();
			const destination = page
				.getByRole("menuitemradio")
				.filter({ hasNotText: /^Chats$/ })
				.first();
			const destinationName = (await destination.innerText()).replace(
				/\s*\(shared\)$/,
				"",
			);
			await destination.click();
			await page
				.getByRole("button", {
					name: `Workspace: ${destinationName}`,
					exact: true,
				})
				.waitFor();
			assert.equal(
				await fresh.inputValue(),
				"Draft before choosing a workspace",
			);
			await fresh.fill("");
			await page.getByRole("button", { name: "New", exact: true }).click();
			await workspace.waitFor();
		}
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
