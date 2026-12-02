import { openExamples } from "./deck-controls";
import { startFixtureServer } from "./fixture-server";
import assert from "node:assert/strict";
import { chromium, type Browser } from "playwright";

const server = await startFixtureServer("/browser-tests/deck.html");
const { origin } = server;
const section = process.env.DECK_CHECK_SECTION ?? "all";
const selectedWidth = Number(process.env.DECK_CHECK_WIDTH ?? 0);
let browser: Browser | undefined;
try {
	browser = await chromium.launch({ headless: true });
	if (section === "all" || section === "snooze") {
		const width = 390;
		const page = await browser.newPage({
			viewport: { width, height: 844 },
			timezoneId: "America/Los_Angeles",
		});
		try {
			await page.clock.setFixedTime(new Date("2026-12-01T14:00:00Z"));
			let submitted: unknown;
			await page.route("**/api/rpc/workInteractions/snooze", async (route) => {
				submitted = route.request().postDataJSON();
				await route.fulfill({
					status: 200,
					contentType: "application/json",
					body: JSON.stringify({ json: {} }),
				});
			});
			await page.goto(`${origin}/browser-tests/card-tldr.html?snooze=1`);
			await page.getByRole("button", { name: "Context", exact: true }).click();
			await page
				.getByText("Save a reminder; the person sends any message.", {
					exact: false,
				})
				.waitFor();
			await page.getByRole("button", { name: "Snooze…", exact: true }).click();
			await page
				.getByRole("button", { name: "Snooze until", exact: true })
				.click();
			await page.locator('td[data-day="2026-12-03"] button').click();
			await page.getByLabel("Snooze until time", { exact: true }).fill("10:30");
			await page
				.getByRole("button", { name: "Until chosen time", exact: true })
				.click();
			await page.waitForFunction(
				() => document.documentElement.dataset.snoozed === "true",
			);
			assert.equal(
				(submitted as { json?: { until?: string } } | undefined)?.json?.until,
				"2026-12-03T18:30:00.000Z",
				"snooze sends the chosen local time as a UTC instant before refreshing",
			);
			assert(
				await page.evaluate(
					() => document.documentElement.scrollWidth <= innerWidth,
				),
				"snooze and context fit the phone",
			);
		} finally {
			await page.close();
		}
	}

	for (const viewport of [
		{ width: 1280, height: 800 },
		{ width: 390, height: 844 },
	].filter(
		(viewport) =>
			section !== "snooze" &&
			(!selectedWidth || selectedWidth === viewport.width),
	)) {
		const page = await browser.newPage({ viewport });
		try {
			if (section === "all" || section === "interactions") {
				await page.goto(`${origin}/browser-tests/deck.html`);
				await openExamples(page);
				const card = page.getByRole("region", {
					name: "Send Morgan the revised delivery date?",
				});
				await card.waitFor();
				assert.equal(
					await page
						.locator('[data-workspace-app-entry="decision-deck"] .fd-decision')
						.count(),
					1,
					"one card at a time",
				);
				assert(
					await page.evaluate(
						() => document.documentElement.scrollWidth <= innerWidth,
					),
					"phone and desktop have no horizontal overflow",
				);
				await card.focus();
				await page.keyboard.press("y");
				await page.getByRole("alertdialog").waitFor();
				await page
					.getByRole("button", { name: "Go back", exact: true })
					.click();
				await card.focus();
				await page.keyboard.press("?");
				await page
					.getByRole("heading", { name: "Keyboard shortcuts", exact: true })
					.waitFor();
				await page.keyboard.press("Escape");
				if (viewport.width < 640) {
					// Phones keep Why this in the action row's "⋯" menu.
					await card.getByRole("button", { name: "More actions" }).click();
					await page
						.getByRole("menuitem", { name: "Why am I seeing this" })
						.click();
				} else
					await page
						.getByRole("button", { name: "Why am I seeing this", exact: true })
						.click();
				await page
					.getByText("Prefer a bounded next step with evidence", {
						exact: false,
					})
					.waitFor();
				await page.keyboard.press("Escape");
				await card.evaluate((element) => {
					element.dispatchEvent(
						new TouchEvent("touchstart", {
							bubbles: true,
							touches: [
								new Touch({
									identifier: 1,
									target: element,
									clientX: 300,
									clientY: 200,
								}),
							],
						}),
					);
					element.dispatchEvent(
						new TouchEvent("touchend", {
							bubbles: true,
							changedTouches: [
								new Touch({
									identifier: 1,
									target: element,
									clientX: 90,
									clientY: 205,
								}),
							],
						}),
					);
				});
				await page
					.getByRole("button", { name: "wrong tone", exact: true })
					.click();
				await page
					.getByRole("region", {
						name: "File this request under Supplier review?",
					})
					.waitFor();
				await page
					.getByRole("region", {
						name: "File this request under Supplier review?",
					})
					.focus();
				await page.keyboard.press("d");
				await page
					.getByRole("region", {
						name: "Which outcome matters most for this project?",
					})
					.waitFor();
				for (let i = 0; i < 4; i++) {
					await page
						.locator('[data-workspace-app-entry="decision-deck"] section')
						.focus();
					await page.keyboard.press("j");
				}
				await page.getByText("All clear", { exact: false }).waitFor();
				assert.equal(
					await page
						.locator('[data-workspace-app-entry="decision-deck"] .fd-decision')
						.count(),
					0,
					"the deck ends instead of wrapping",
				);
				assert(
					await page
						.getByText(/\d+ practice choices in this preview\./)
						.isVisible(),
					"completion identifies the unsaved practice choices",
				);
				assert.equal(
					await page.getByText("Next cards at", { exact: false }).count(),
					0,
					"completion does not defer the shared queue behind a local batch",
				);
				console.log(
					`Decision deck browser passed: ${viewport.width}x${viewport.height}`,
				);
			}
			if (viewport.width === 390 && (section === "all" || section === "tldr")) {
				for (const [mcp, dark] of [
					[false, true],
					[true, false],
				] as const) {
					await page.goto(
						`${origin}/browser-tests/card-tldr.html?${mcp ? "mcp=1&" : ""}${dark ? "dark=1" : ""}`,
					);
					const plain = page.getByRole(mcp ? "article" : "region", {
						name: "Save a follow-up task for Jules?",
					});
					await plain.waitFor();
					await page.evaluate(async () => {
						await document.fonts.ready;
						await Promise.all(
							document
								.getAnimations()
								.filter(
									(animation) =>
										animation.effect?.getTiming().iterations !== Infinity,
								)
								.map((animation) => animation.finished.catch(() => {})),
						);
					});
					await page
						.getByRole("button", { name: "Save task", exact: false })
						.waitFor();
					assert(
						!(await page
							.getByText("Source invocation:", { exact: false })
							.first()
							.isVisible()),
						"technical source stays behind Details",
					);
					assert(
						await page.evaluate(
							() => document.documentElement.scrollWidth <= innerWidth,
						),
						"plain card has no horizontal overflow",
					);
					if (process.env.CARD_TLDR_SCREENSHOT_DIR)
						await page.screenshot({
							path: `${process.env.CARD_TLDR_SCREENSHOT_DIR}/card-tldr-${mcp ? "mcp" : "after"}-${viewport.width}-${dark ? "dark" : "light"}.png`,
							fullPage: true,
						});
					if (mcp) {
						await plain.locator("summary").focus();
						await page.keyboard.press("Enter");
					} else
						await page
							.getByRole("button", {
								name: "Details for agents",
								exact: true,
							})
							.click();
					assert(
						await page
							.getByText("Source invocation:", { exact: false })
							.filter({ visible: true })
							.first()
							.isVisible(),
						"the exact source remains available",
					);
					if (process.env.CARD_TLDR_SCREENSHOT_DIR && !mcp) {
						await page.goto(
							`${origin}/browser-tests/card-tldr.html?before=1${dark ? "&dark=1" : ""}`,
						);
						await page
							.getByText("Source invocation:", { exact: false })
							.first()
							.waitFor();
						await page.evaluate(async () => {
							await Promise.all(
								document
									.getAnimations()
									.filter(
										(animation) =>
											animation.effect?.getTiming().iterations !== Infinity,
									)
									.map((animation) => animation.finished.catch(() => {})),
							);
						});
						await page.screenshot({
							path: `${process.env.CARD_TLDR_SCREENSHOT_DIR}/card-tldr-before-${viewport.width}-${dark ? "dark" : "light"}.png`,
							fullPage: true,
						});
					}
				}
			}
		} finally {
			await page.close();
		}
	}
	if (
		section === "all" ||
		(section === "interactions" && selectedWidth === 1280)
	)
		assert.equal(server.exitCode(), null, "Own fixture server stayed alive");
} finally {
	await browser?.close();
	await server.stop();
}
