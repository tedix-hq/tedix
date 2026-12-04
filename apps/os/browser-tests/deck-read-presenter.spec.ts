import assert from "node:assert/strict";
import { chromium } from "playwright";
import { startFixtureServer } from "./fixture-server";

// Journey: someone presents a read-only deck and jumps between slides: the
// Jump to slide list picks a slide, Space advances, Tab past the last option
// closes the list and keeps focus in the presenter, Escape first closes only
// the list and returns focus to its button, then a second Escape exits.
const fixture = "/browser-tests/deck-read-presenter.html";
const server = await startFixtureServer(fixture);

try {
	const browser = await chromium.launch();
	try {
		const context = await browser.newContext({
			viewport: { width: 1280, height: 844 },
		});
		const page = await context.newPage();
		const errors: string[] = [];
		page.on("pageerror", (error) => errors.push(error.message));

		await page.goto(`${server.origin}${fixture}`);
		await page.getByRole("button", { name: "Present" }).click();

		const dialog = page.getByRole("dialog", { name: "Presentation mode" });
		await dialog.waitFor();

		// Jump to slide 2, then press Space to reach the final slide (3 / 3).
		const jumpTrigger = dialog.getByRole("button", { name: "Jump to slide" });
		await jumpTrigger.click();
		const slideList = dialog.getByRole("navigation", { name: "Slides" });
		await slideList.waitFor();
		await dialog.getByRole("button", { name: "Slide 2: Details" }).click();
		await slideList.waitFor({ state: "hidden" });
		assert.match(await jumpTrigger.innerText(), /2 \/ 3/);

		await page.keyboard.press("Space");
		assert.match(await jumpTrigger.innerText(), /3 \/ 3/);
		assert.equal(
			await dialog.getByRole("button", { name: "Next slide" }).isDisabled(),
			true,
		);

		// Reopen Jump to slide on the final slide and Tab past the last option.
		await jumpTrigger.click();
		await slideList.waitFor();
		await page.waitForFunction(
			() =>
				document.activeElement?.getAttribute("aria-label") ===
				"Slide 1: Overview",
		);
		await page.keyboard.press("Tab");
		await page.keyboard.press("Tab");
		await page.keyboard.press("Tab");

		await slideList.waitFor({ state: "hidden" });
		assert.equal(await jumpTrigger.getAttribute("aria-expanded"), "false");
		assert.equal(await dialog.isVisible(), true);
		const focusAfterTab = await page.evaluate(() => ({
			insideDialog: !!document
				.querySelector('[role="dialog"][aria-label="Presentation mode"]')
				?.contains(document.activeElement),
			text: document.activeElement?.textContent?.trim() ?? "",
		}));
		assert.equal(focusAfterTab.insideDialog, true);
		assert.match(focusAfterTab.text, /Notes/);

		// Escape closes only the jump menu and restores focus to Jump to slide.
		await jumpTrigger.click();
		await slideList.waitFor();
		await page.waitForFunction(
			() =>
				document.activeElement?.getAttribute("aria-label") ===
				"Slide 1: Overview",
		);
		await page.keyboard.press("Escape");
		await slideList.waitFor({ state: "hidden" });
		assert.equal(await dialog.isVisible(), true);
		assert.equal(await jumpTrigger.getAttribute("aria-expanded"), "false");
		await page.waitForFunction(
			() =>
				document.activeElement?.getAttribute("aria-label") === "Jump to slide",
		);

		// Escape again exits Presentation mode.
		await page.keyboard.press("Escape");
		await dialog.waitFor({ state: "hidden" });

		assert.deepEqual(errors, []);
		await context.close();
		console.log("PASS Deck read-view presenter jump menu Tab dismissal");
	} finally {
		await browser.close();
	}
} finally {
	await server.stop();
}
