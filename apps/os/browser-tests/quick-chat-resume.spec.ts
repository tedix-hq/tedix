import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "playwright";
import { startFixtureServer } from "./fixture-server";

// Journey: a person sends a quick chat question to Home and reloads the page while Home is still working; after the reload the panel shows the question, is thinking again, and fills in the answer, and a later reload shows the settled thread without resuming it.
// A turn that ended without an answer after a reload (says so, offers Retry) is unit-tested in apps/widget/src/embed/runtime-conversations.test.ts.
const shots = process.env.QUICK_CHAT_RESUME_SHOTS;
if (shots) mkdirSync(shots, { recursive: true });

const server = await startFixtureServer(
	"/browser-tests/quick-chat-resume.html",
);
let browser: Browser | undefined;

async function openPanel(page: Page) {
	await page.locator(".tedix-launcher").click();
	await page.locator(".tedix-panel[data-open]").waitFor();
}

const thinking = (page: Page) =>
	page.locator(".tedix-message-assistant .tedix-thinking");

try {
	browser = await chromium.launch({ headless: true });
	const question = "Remind me to call Emile";
	const page = await browser.newPage({
		viewport: { width: 1280, height: 900 },
		reducedMotion: "reduce",
	});
	const snap = (name: string) =>
		shots
			? page.screenshot({ path: join(shots, `${name}.png`) })
			: Promise.resolve();
	// The fixture's Home run finishes only when the test releases it.
	const completion = Promise.withResolvers<void>();
	await page.route("**/browser-tests/quick-chat-complete", async (route) => {
		await completion.promise;
		await route.fulfill({ status: 204 });
	});
	try {
		await page.goto(
			`${server.origin}/browser-tests/quick-chat-resume.html?controlled`,
		);
		await openPanel(page);
		await page.locator(".tedix-input").fill(question);
		await page.locator(".tedix-send").click();
		await thinking(page).waitFor();
		await page.reload();
		await openPanel(page);
		await page.getByText(question).waitFor();

		const answer = page.getByText(`Answered after reload: ${question}`);
		await thinking(page).waitFor();
		assert.equal(
			await page.locator(".tedix-send").getAttribute("data-state"),
			"stop",
			"the resumed turn can be stopped",
		);
		await snap("resume-thinking");
		completion.resolve();
		await answer.waitFor({ timeout: 10_000 });
		assert.equal(await thinking(page).count(), 0);
		assert.equal(
			await page.locator(".tedix-send").getAttribute("data-state"),
			null,
		);
		assert.equal(await page.locator(".tedix-input").isDisabled(), false);
		await snap("resume-answered");
		// A later reload shows the settled thread without resuming it.
		await page.reload();
		await openPanel(page);
		await answer.waitFor();
		assert.equal(await thinking(page).count(), 0);
		console.log("PASS quick chat resume after reload");
	} finally {
		completion.resolve();
		await page.close();
	}
} finally {
	await browser?.close();
	await server.stop();
}
