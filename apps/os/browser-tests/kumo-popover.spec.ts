import assert from "node:assert/strict";
import { chromium, webkit, type Page } from "playwright";
import { startFixtureServer } from "./fixture-server";

// Journey: someone opens the shared Kumo popover from a corner trigger on a
// desktop (Chromium) and on a narrow phone (WebKit); in every portal target it
// fits the viewport, scrolls inside itself, takes focus and returns it on
// Escape. On the desktop they also check custom and no focus, hover opening,
// reduced motion, and dismissal by outside click, nested Select and Tab.
const fixture = "/browser-tests/kumo-popover.html";
const server = await startFixtureServer(fixture);
async function settled(page: Page) {
	await page.waitForFunction(
		() =>
			!document.querySelector("[data-starting-style], [data-ending-style]") &&
			document
				.getAnimations()
				.every((animation) => animation.playState !== "running"),
	);
}
try {
	for (const [engine, width, theme] of [
		[chromium, 1280, "light"],
		[webkit, 390, "dark"],
	] as const) {
		const browser = await engine.launch();
		try {
			const context = await browser.newContext({
				viewport: { width, height: 844 },
				colorScheme: theme,
				reducedMotion: "no-preference",
			});
			const page = await context.newPage();
			const errors: string[] = [];
			page.on("pageerror", (error) => errors.push(error.message));
			for (const target of ["provider", "explicit", "body"]) {
				await page.goto(
					`${server.origin}${fixture}?theme=${theme}&target=${target}`,
				);
				const trigger = page.getByRole("button", { name: "Open popup" });
				await trigger.focus();
				await page.keyboard.press("Enter");
				const popup = page.getByRole("dialog", { name: "Adapter popup" });
				await popup.waitFor();
				await settled(page);
				await page.waitForFunction(
					() =>
						document.activeElement?.getAttribute("aria-label") ===
						"First field",
				);
				const geometry = await popup.evaluate((element) => {
					const rect = element.getBoundingClientRect();
					const style = getComputedStyle(element);
					return {
						owner:
							element.closest("#provider-portal, #explicit-portal")?.id ??
							"body",
						left: rect.left,
						right: rect.right,
						top: rect.top,
						bottom: rect.bottom,
						available: parseFloat(style.getPropertyValue("--available-height")),
						height: rect.height,
						overflow: style.overflowY,
						zIndex: getComputedStyle(element.parentElement!).zIndex,
						fontSize: style.fontSize,
						shadow: style.boxShadow,
						expectedShadow: getComputedStyle(
							document.getElementById("style-reference")!,
						).boxShadow,
						side: element.getAttribute("data-side"),
						overscroll: style.overscrollBehaviorY,
						duration: style.transitionDuration,
						instant: element.getAttribute("data-instant"),
						easing: style.transitionTimingFunction,
						bodyOverflow: getComputedStyle(document.body).overflow,
					};
				});
				assert.equal(
					geometry.owner,
					target === "body" ? "body" : `${target}-portal`,
				);
				assert(
					geometry.left >= 0 && geometry.right <= width,
					JSON.stringify(geometry),
				);
				assert(
					geometry.top >= 0 && geometry.bottom <= 844,
					JSON.stringify(geometry),
				);
				assert(geometry.height <= geometry.available + 1);
				assert.equal(geometry.overflow, "auto");
				assert.equal(geometry.zIndex, "200");
				assert.equal(geometry.fontSize, "14px");
				assert.equal(geometry.shadow, geometry.expectedShadow);
				assert.notEqual(geometry.side, "bottom");
				assert.equal(geometry.overscroll, "contain");
				assert.equal(geometry.instant, "click");
				assert.equal(geometry.duration, "0s");
				assert.equal(geometry.easing, "cubic-bezier(0.4, 0, 0.2, 1)");
				assert.notEqual(geometry.bodyOverflow, "hidden");
				await popup.hover();
				await page.mouse.wheel(0, 250);
				await page.waitForFunction(
					() => (document.querySelector('[role="dialog"]')?.scrollTop ?? 0) > 0,
				);
				await page.mouse.move(1, 1);
				await page.mouse.wheel(0, 100);
				await page.waitForFunction(() => window.scrollY > 0);
				await page.keyboard.press("Escape");
				await popup.waitFor({ state: "hidden" });
				assert(
					await trigger.evaluate(
						(element) => document.activeElement === element,
					),
				);
			}
			// Focus, motion and dismissal do not depend on the layout: desktop only.
			if (width === 1280) {
				await page.goto(
					`${server.origin}${fixture}?theme=${theme}&focus=custom`,
				);
				await page.getByRole("button", { name: "Open popup" }).click();
				await page.waitForFunction(
					() =>
						document.activeElement?.getAttribute("aria-label") ===
						"Chosen field",
				);
				await page.keyboard.press("Escape");
				await page.waitForFunction(
					() => document.activeElement?.textContent === "After popup",
				);
				await page.goto(`${server.origin}${fixture}?theme=${theme}&hover`);
				await page.getByRole("button", { name: "Open popup" }).hover();
				const hoverPopup = page.getByRole("dialog", {
					name: "Adapter popup",
				});
				await hoverPopup.waitFor();
				await settled(page);
				assert.equal(
					await hoverPopup.evaluate(
						(element) => getComputedStyle(element).transitionDuration,
					),
					"0.15s",
				);
				await page.emulateMedia({ reducedMotion: "reduce" });
				await page.goto(`${server.origin}${fixture}?theme=${theme}&focus=none`);
				const trigger = page.getByRole("button", { name: "Open popup" });
				await trigger.click();
				const popup = page.getByRole("dialog", { name: "Adapter popup" });
				await popup.waitFor();
				await settled(page);
				assert(
					await trigger.evaluate(
						(element) => document.activeElement === element,
					),
				);
				assert.equal(
					await popup.evaluate(
						(element) => getComputedStyle(element).transitionProperty,
					),
					"none",
				);
				await page.getByRole("textbox", { name: "Chosen field" }).click();
				await page.keyboard.press("Escape");
				await popup.waitFor({ state: "hidden" });
				assert.equal(
					await trigger.evaluate(
						(element) => document.activeElement === element,
					),
					false,
				);

				// Transient dismissal: inside click, nested portaled Select, outside
				// clicks (nonfocusable and focusable), and Tab / Shift-Tab focus exit.
				await page.goto(`${server.origin}${fixture}?theme=${theme}&compact`);
				const dismissTrigger = page.getByRole("button", { name: "Open popup" });
				const dismissPopup = page.getByRole("dialog", {
					name: "Adapter popup",
				});
				await dismissTrigger.click();
				await dismissPopup.waitFor();
				await settled(page);

				// Clicking non-interactive content inside the popup keeps it open.
				await dismissPopup.getByText("Adapter popup").click();
				assert.equal(await dismissPopup.isVisible(), true);

				// Nested portaled Select: Escape closes only the Select; picking an
				// option updates the value and keeps the Popover open.
				const nestedSelect = dismissPopup.getByRole("combobox", {
					name: "Nested choice",
				});
				await nestedSelect.click();
				const beta = page.getByRole("option", { name: "Beta" });
				await beta.waitFor();
				await page.keyboard.press("Escape");
				await beta.waitFor({ state: "hidden" });
				assert.equal(await dismissPopup.isVisible(), true);
				await nestedSelect.click();
				await beta.waitFor();
				await beta.click();
				await beta.waitFor({ state: "hidden" });
				assert.equal(await dismissPopup.isVisible(), true);
				assert.match(await nestedSelect.innerText(), /Beta/);

				// Outside click on nonfocusable content dismisses the popup.
				await page.locator("#outside-nonfocusable").click();
				await dismissPopup.waitFor({ state: "hidden" });

				// Outside click on focusable content dismisses the popup and focuses it.
				await dismissTrigger.click();
				await dismissPopup.waitFor();
				const outsideInput = page.getByRole("textbox", {
					name: "Before popup",
				});
				await outsideInput.click();
				await dismissPopup.waitFor({ state: "hidden" });
				assert(
					await outsideInput.evaluate(
						(element) => document.activeElement === element,
					),
				);

				// Tab past the last focusable control leaves the popup and dismisses it.
				await dismissTrigger.click();
				await dismissPopup.waitFor();
				await page.waitForFunction(
					() =>
						document.activeElement?.getAttribute("aria-label") ===
						"First field",
				);
				await nestedSelect.focus();
				await page.keyboard.press("Tab");
				await dismissPopup.waitFor({ state: "hidden" });

				// Shift-Tab past the first control and trigger leaves and dismisses it.
				await dismissTrigger.click();
				await dismissPopup.waitFor();
				await page.waitForFunction(
					() =>
						document.activeElement?.getAttribute("aria-label") ===
						"First field",
				);
				await page.keyboard.press("Shift+Tab");
				if (await dismissPopup.isVisible()) {
					await page.keyboard.press("Shift+Tab");
				}
				await dismissPopup.waitFor({ state: "hidden" });
			}

			assert.deepEqual(errors, []);
			await context.close();
			console.log(`PASS Kumo popover ${engine.name()} ${width}px ${theme}`);
		} finally {
			await browser.close();
		}
	}
} finally {
	await server.stop();
}
