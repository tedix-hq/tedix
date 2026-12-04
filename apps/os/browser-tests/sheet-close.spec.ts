import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { chromium, webkit } from "playwright";
import { startFixtureServer } from "./fixture-server";

// Journey: someone opens a long Sheet (from the right on a desktop, from the
// bottom on a phone) and closes it by click, tap, keyboard or a downward drag
// on the phone; the Close button stays a 44px target in view while scrolled.
const server = await startFixtureServer("/browser-tests/dialogs.html");
const evidence = process.env.TEDIX_SCREENSHOT_DIR;
if (evidence) await mkdir(evidence, { recursive: true });
try {
	for (const [engine, width, theme, side] of [
		[chromium, 1280, "light", "right"],
		[webkit, 375, "dark", "bottom"],
	] as const) {
		const browser = await engine.launch({ headless: true });
		try {
			const page = await browser.newPage({
				viewport: { width, height: 740 },
				colorScheme: theme,
				reducedMotion: "reduce",
				hasTouch: width === 375,
			});
			const label = `${engine.name()}-${width}-${theme}-${side}`;
			await page.goto(
				`${server.origin}/browser-tests/dialogs.html?view=sheet&long&theme=${theme}`,
			);
			const opener = page.getByRole("button", { name: "Open details" });
			await opener.click();
			const sheet = page.getByRole("dialog", { name: "Source details" });
			await sheet.waitFor();
			await page.waitForFunction(
				() => !document.querySelector("[data-starting-style]"),
			);
			assert.equal(
				await sheet.getAttribute("data-side"),
				side,
				`${label}: adapter picks expected side by viewport`,
			);
			const close = sheet.getByRole("button", {
				name: "Close",
				exact: true,
			});
			for (const scrolled of [false, true]) {
				if (scrolled) {
					await sheet.evaluate((el) => {
						el.scrollTop = el.scrollHeight;
					});
					assert(
						await sheet.evaluate((el) => el.scrollTop > 0),
						`${label}: scroll exercised`,
					);
				}
				const geometry = await close.evaluate((el) => {
					const r = el.getBoundingClientRect();
					return {
						width: r.width,
						height: r.height,
						inView:
							r.left >= 0 &&
							r.top >= 0 &&
							r.right <= innerWidth &&
							r.bottom <= innerHeight,
						hits: [
							[2, r.height / 2],
							[r.width / 2, 2],
							[r.width / 2, r.height / 2],
							[r.width - 2, r.height / 2],
							[r.width / 2, r.height - 2],
						].every(([x, y]) =>
							el.contains(document.elementFromPoint(r.left + x!, r.top + y!)),
						),
					};
				});
				assert(
					geometry.width >= 44 &&
						geometry.height >= 44 &&
						geometry.inView &&
						geometry.hits,
					`${label} scrolled=${scrolled}: ${JSON.stringify(geometry)}`,
				);
			}
			if (evidence) await page.screenshot({ path: `${evidence}/${label}.png` });
			if (width === 375) await close.tap();
			else await close.click();
			await sheet.waitFor({ state: "hidden" });
			await opener.focus();
			await page.keyboard.press("Enter");
			await sheet.waitFor();
			await close.focus();
			await page.keyboard.press("Enter");
			await sheet.waitFor({ state: "hidden" });
			if (width === 375) {
				await opener.click();
				await sheet.waitFor();
				await page.waitForFunction(
					() => !document.querySelector("[data-starting-style]"),
				);
				const box = await sheet.boundingBox();
				assert(box, `${label}: sheet has bounding box`);
				const x = box.x + box.width / 2;
				const startY = box.y + 12;
				const endY = box.y + Math.min(box.height * 0.75, 360);
				await page.mouse.move(x, startY);
				await page.mouse.down();
				await page.mouse.move(x, endY, { steps: 12 });
				await page.mouse.up();
				await sheet.waitFor({ state: "hidden" });
			}
			await page.close();
			console.log(`Sheet close passed: ${label}`);
		} finally {
			await browser.close();
		}
	}
} finally {
	await server.stop();
}
