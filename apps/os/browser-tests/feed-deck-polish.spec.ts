import assert from "node:assert/strict";
import { startFixtureServer } from "./fixture-server";
import { openExamples, settleAnimations } from "./deck-controls";
import { chromium, type Browser, type Page } from "playwright";
import { learnDecisions } from "@tedix/api-contract/utils/decision-learning";
import { WorkInteractionInboxRowSchema } from "@tedix/api-contract/schemas/work-interactions";

// Journey: a person works through Work > Activity and the Deck in a real browser: filters and the Decision context sheet by keyboard, practice and real cards by key, mouse and touch, a typed approval read in Details and submitted once, a partial source failure retried, and reduced motion honoured; each step keeps its layout at the phone and desktop widths where that layout differs.
// Feed row byline, focus ring, handled-update text and attachment previews are covered in WebKit by feed-lean.spec.ts.

/** Phones keep Why this in the Deck action row's "⋯" menu. */
async function openWhy(page: Page) {
	const why = page.getByRole("button", {
		name: "Why am I seeing this",
		exact: true,
	});
	if (await why.isVisible()) return why.click();
	await page
		.locator(".fd-deck-current")
		.getByRole("button", { name: "More actions" })
		.click();
	await page.getByRole("menuitem", { name: "Why am I seeing this" }).click();
}

async function waitForClosure(page: Page, scenario: string) {
	try {
		await page.locator(".fd-closure").waitFor();
	} catch (cause) {
		throw new Error(
			`${scenario}: closure missing at ${page.url()}\n${await page.locator("body").innerText()}`,
			{ cause },
		);
	}
}

const server = await startFixtureServer("/browser-tests/feed-deck-polish.html");
const { origin } = server;
let browser: Browser | undefined;
try {
	browser = await chromium.launch({ headless: true });
	// Step: the project filter searches a long list and says when nothing matches.
	{
		const width = 1280;
		const page = await browser.newPage({ viewport: { width, height: 844 } });
		await page.goto(
			`${origin}/browser-tests/feed-deck-polish.html?surface=filters`,
		);
		const project = page.getByRole("combobox", { name: "Decision project" });
		await project.click();
		const input = page.getByRole("combobox", { name: "Find a project" });
		await input.fill("Project 17");
		await page
			.getByRole("option", { name: "Project 17", exact: true })
			.waitFor();
		if ((await page.getByRole("option").count()) !== 1)
			throw new Error("Project search did not filter long list");
		await page.keyboard.press("ArrowDown");
		await page.keyboard.press("Enter");
		await page.waitForFunction(() =>
			document
				.querySelector('[aria-label="Decision project"]')
				?.textContent?.includes("Project 17"),
		);
		await project.click();
		await input.fill("No such project");
		await page.getByText("No projects found", { exact: true }).waitFor();
		await page.keyboard.press("Escape");
		await page.close();
	}
	// Step: on a phone, the Deck filters work from the keyboard; on both widths the
	// Decision context sheet opens without moving the main column, traps and
	// returns focus, reopens with i and after a reload.
	for (const [width, theme, surface, palette] of [
		[390, "dark", "question", "default"],
		[1280, "dark", "feed", "blue"],
	] as const) {
		const page = await browser.newPage({
			viewport: { width, height: 844 },
			colorScheme: theme,
		});
		await page.goto(
			`${origin}/browser-tests/feed-deck-polish.html?shell&surface=${surface}&theme=${theme}&palette=${palette}`,
		);
		if (surface === "question") {
			const filters = page.getByRole("button", {
				name: "Filters",
				exact: true,
			});
			const kind = page.getByRole("combobox", { name: "Decision kind" });
			if (width === 390) await filters.click();
			await kind.focus();
			await page.keyboard.press("Enter");
			const popup = page.locator(".fd-filter-options:visible");
			await popup.waitFor();
			await settleAnimations(page);
			await page.waitForFunction(
				() => document.activeElement?.getAttribute("role") === "option",
			);
			const geometry = await popup.evaluate((node) => ({
				width: (node as HTMLElement).offsetWidth,
				padding: getComputedStyle(node).padding,
				rowHeight:
					node.querySelector<HTMLElement>('[role="option"]')!.offsetHeight,
			}));
			if (
				geometry.width < 200 ||
				geometry.width > 260 ||
				geometry.padding !== "4px" ||
				geometry.rowHeight !== (width < 640 ? 44 : 32)
			)
				throw new Error(`Filter geometry: ${JSON.stringify(geometry)}`);
			if (await popup.getByRole("button", { name: "Decision history" }).count())
				throw new Error("Deck view toggle is inside the Kind filter");
			await page.keyboard.type("Answer");
			await page.keyboard.press("Enter");
			await popup.waitFor({ state: "hidden" });
			await page.waitForFunction(() =>
				document
					.querySelector('[aria-label="Decision kind"]')
					?.textContent?.includes("Answer"),
			);
			await page.waitForFunction(
				() =>
					document.activeElement?.getAttribute("aria-label") ===
					"Decision kind",
			);
			await kind.click();
			await settleAnimations(page);
			await page.waitForFunction(
				() => document.activeElement?.getAttribute("role") === "option",
			);
			if (
				(await page
					.getByRole("option", { name: "Answer", exact: true })
					.getAttribute("aria-selected")) !== "true"
			)
				throw new Error("Kind selection was not retained");
			await page.keyboard.press("Home");
			await page.keyboard.press("Enter");
			await popup.waitFor({ state: "hidden" });
			const project = page.getByRole("combobox", {
				name: "Decision project",
			});
			await project.click();
			await settleAnimations(page);
			await page.waitForFunction(
				() => document.activeElement?.getAttribute("role") === "option",
			);
			await page.keyboard.type("All projects");
			await page.keyboard.press("Enter");
			await popup.waitFor({ state: "hidden" });
			const urgency = page.getByRole("combobox", {
				name: "Decision urgency",
			});
			await urgency.click();
			await settleAnimations(page);
			await page.waitForFunction(
				() => document.activeElement?.getAttribute("role") === "option",
			);
			await page.keyboard.press("Home");
			await page.keyboard.press("ArrowDown");
			await page.keyboard.press("Enter");
			await popup.waitFor({ state: "hidden" });
			await page.waitForFunction(() =>
				document
					.querySelector('[aria-label="Decision urgency"]')
					?.textContent?.includes("Needs you now"),
			);
			await urgency.click();
			await settleAnimations(page);
			await page.waitForFunction(
				() => document.activeElement?.getAttribute("role") === "option",
			);
			await page.keyboard.press("Home");
			await page.keyboard.press("Enter");
			await popup.waitFor({ state: "hidden" });
			await kind.click();
			await settleAnimations(page);
			await page.waitForFunction(
				() => document.activeElement?.getAttribute("role") === "option",
			);
			await page.keyboard.press("Escape");
			await popup.waitFor({ state: "hidden" });
			if (width === 390) await page.keyboard.press("Escape");
			const url = page.url();
			await page
				.getByRole("button", { name: "Decision history", exact: true })
				.click();
			if (page.url() !== url)
				throw new Error("View toggle changed route state");
			await page.getByRole("button", { name: "For you", exact: true }).click();
		}
		const trigger = page.locator("header").getByRole("button", {
			name: "Decision context",
			exact: true,
		});
		await trigger.waitFor();
		const before = (await page.locator(".fd-context-main").boundingBox())!;
		const target = (await trigger.boundingBox())!;
		if (width === 390 && (target.width < 44 || target.height < 44))
			throw new Error("Context entry is below the mobile touch floor");
		await trigger.focus();
		await page.keyboard.press("Enter");
		const dialog = page.locator("[data-decision-context]:visible");
		await dialog.waitFor();
		await settleAnimations(page);
		const after = (await page.locator(".fd-context-main").boundingBox())!;
		if (
			Math.abs(before.width - after.width) > 1 ||
			Math.abs(before.x - after.x) > 1
		)
			throw new Error("Opening context changed the main column geometry");
		if ((await dialog.getAttribute("role")) !== "dialog")
			throw new Error("Context entry did not open a Kumo Sheet");
		if (process.env.TEDIX_SCREENSHOT_DIR)
			await page.screenshot({
				path: `${process.env.TEDIX_SCREENSHOT_DIR}/work-context-${surface === "question" ? "deck" : "feed"}-${width}-${theme}-${palette}.png`,
			});
		for (let i = 0; i < 8; i++) {
			await page.keyboard.press("Tab");
			await page.waitForFunction(() =>
				document.activeElement?.closest("[data-decision-context]"),
			);
		}
		if (
			await page.evaluate(
				() => document.documentElement.scrollWidth > innerWidth,
			)
		)
			throw new Error(`Context overflows at ${width}/${theme}`);
		await page.keyboard.press("Escape");
		await dialog.waitFor({ state: "hidden" });
		await page.waitForFunction(
			() =>
				document.activeElement?.getAttribute("aria-label") ===
				"Decision context",
		);
		await page.keyboard.press("i");
		await dialog.waitFor();
		await page.reload();
		await dialog.waitFor();
		await dialog
			.getByRole("button", { name: "Close decision context" })
			.click();
		await dialog.waitFor({ state: "hidden" });
		await page.keyboard.press("Tab");
		if (
			await page.evaluate(() =>
				Boolean(document.activeElement?.closest("[data-decision-context]")),
			)
		)
			throw new Error("Closed context remained in keyboard navigation");
		if (surface === "question") {
			await page.getByRole("textbox", { name: "Your answer" }).press("i");
			if (await dialog.isVisible()) throw new Error("Typing i opened context");
			await openWhy(page);
			await dialog
				.getByRole("heading", {
					name: "Why am I seeing this",
					exact: true,
				})
				.waitFor();
			await page.keyboard.press("Escape");
			await dialog.waitFor({ state: "hidden" });
			await page
				.getByRole("button", { name: "Details for agents", exact: true })
				.click();
			await dialog.waitFor();
		}
		await page.close();
	}
	// Step: a practice card keeps its type, colours and actions; a mouse drag
	// selects text instead of moving it; a typed approval is read in Details and
	// submitted once; the Activity rows keep their actions, menu and rhythm.
	for (const [width, theme] of [
		[390, "dark"],
		[1440, "light"],
	] as const) {
		const page = await browser.newPage({
			viewport: { width, height: width === 390 ? 844 : 900 },
			colorScheme: theme,
		});
		await page.goto(
			`${origin}/browser-tests/feed-deck-polish.html?cards=one&theme=${theme}`,
		);
		await openExamples(page);
		await page.keyboard.press("Escape");
		const title = page.locator('[data-slot="card-title"]');
		await title.waitFor();
		await settleAnimations(page);
		if (
			(await title.evaluate((el) =>
				Number.parseFloat(getComputedStyle(el).fontSize),
			)) < 20
		)
			throw new Error("Proposal lost its type hierarchy");
		if (
			await page.evaluate(
				() => document.documentElement.scrollWidth > innerWidth,
			)
		)
			throw new Error(`Deck overflows at ${width}/${theme}`);
		const primary = page.locator('[data-decision-intent="approve"]');
		if (
			await page
				.locator(".fd-decision")
				.evaluate((el) => el === document.activeElement)
		)
			throw new Error("Card stole focus on load");
		if (
			!(await primary
				.locator("xpath=ancestor::*[@data-slot='card-footer']")
				.count()) ||
			!(await page.locator('[data-slot="card-footer"] .fd-card-why').count())
		)
			throw new Error("Card actions and Why this must share one surface");
		const deckGeometry = await page.locator(".fd-card").evaluate((card) => {
			const notice = document
				.querySelector(".fd-practice-notice")!
				.getBoundingClientRect();
			const box = card.getBoundingClientRect();
			return {
				left: notice.left - box.left,
				gap: box.top - notice.bottom,
				whyMargin: getComputedStyle(card.querySelector(".fd-card-why")!)
					.marginLeft,
			};
		});
		if (
			Math.abs(deckGeometry.left) > 1 ||
			deckGeometry.gap !== 12 ||
			deckGeometry.whyMargin !== "0px"
		)
			throw new Error(
				`Deck notice and tertiary actions: ${JSON.stringify(deckGeometry)}`,
			);
		const rejectBefore = await page
			.locator('[data-decision-intent="reject"]')
			.boundingBox();
		await primary.hover();
		const rejectAfter = await page
			.locator('[data-decision-intent="reject"]')
			.boundingBox();
		if (
			rejectBefore?.x !== rejectAfter?.x ||
			rejectBefore?.y !== rejectAfter?.y
		)
			throw new Error("Key cap hover moved the adjacent action");
		const colors = await primary.evaluate((el) => ({
			fill: getComputedStyle(el).backgroundColor,
			text: getComputedStyle(el).color,
			expectedText: getComputedStyle(el)
				.getPropertyValue("--primary-foreground")
				.trim(),
		}));
		if (
			colors.text !==
				(theme === "light" ? "rgb(255, 255, 255)" : "rgb(3, 3, 3)") ||
			colors.fill === "rgba(0, 0, 0, 0)"
		)
			throw new Error(
				`Approve lost its tenant fill or contrasting text: ${JSON.stringify(colors)}`,
			);
		const type = await title.evaluate((el) => ({
			family: getComputedStyle(el).fontFamily,
			weight: getComputedStyle(el).fontWeight,
		}));
		if (/mono/i.test(type.family) || type.weight !== "600")
			throw new Error(`Wrong display type: ${JSON.stringify(type)}`);
		if (
			(await page
				.locator(".fd-deck")
				.evaluate((el) => getComputedStyle(el).backgroundImage)) !== "none"
		)
			throw new Error("Deck background is decorated");
		await title.scrollIntoViewIfNeeded();
		const box = (await title.boundingBox())!;
		const x = box.x + 30,
			y = box.y + 20;
		await page.mouse.move(x, y);
		await page.mouse.down();
		await page.mouse.move(x + 110, y, { steps: 12 });
		await page.mouse.up();
		if (
			(await page.locator(".fd-decision").getAttribute("data-dragging")) !==
			"false"
		)
			throw new Error("Mouse drag moved the card");
		if (!(await page.evaluate(() => Boolean(getSelection()?.toString()))))
			throw new Error("Mouse drag could not select title text");
		await page.locator(".fd-decision").focus();
		await page.keyboard.press("y");
		await waitForClosure(page, `Keyboard practice ${width}`);
		// 3616fc8d3 removed the Details trigger; b809a154c9 restored access
		// through Details for agents. Read the rail's full prompt before acting.
		{
			const responses: Record<string, unknown>[] = [];
			// Saving invalidates the inbox. The shared demo API has other cards,
			// so its response would replace this fixture instead of showing closure.
			await page.route("**/api/rpc/workInteractions/listInbox**", (route) =>
				route.fulfill({
					json: {
						json: {
							data: [],
							hasMore: false,
							nextCursor: null,
							observedAt: new Date().toISOString(),
						},
					},
				}),
			);
			await page.route("**/api/rpc/workInteractions/respond", async (route) => {
				responses.push(route.request().postDataJSON().json);
				await route.fulfill({ json: { json: {} } });
			});
			await page.goto(
				`${origin}/browser-tests/feed-deck-polish.html?shell&surface=approval&theme=${theme}`,
			);
			await page
				.getByRole("heading", { name: "Approve fictional test login" })
				.waitFor();
			if (
				!(await page
					.getByRole("button", { name: "Approve", exact: true })
					.isEnabled()) ||
				(await page.getByRole("textbox", { name: "Your answer" }).count())
			)
				throw new Error("Typed approval regressed to a free-text question");
			if (await page.getByText("Prepared args:", { exact: false }).isVisible())
				throw new Error("Raw approval arguments leaked outside Details");
			await page
				.getByRole("button", { name: "Details for agents", exact: true })
				.click();
			const context = page.locator("[data-decision-context]:visible");
			const prompt = context
				.locator('[data-context-section="details"]')
				.getByText("Prepared args:", { exact: false });
			await prompt.waitFor();
			assert(
				(await prompt.innerText()).includes(
					"Prepared args: target=viewer@example.com",
				),
				`${width}: approval target is not readable in the details rail`,
			);
			assert(
				(await prompt.innerText()).includes(
					"This returns a non-delivered test-only link.",
				),
				`${width}: approval consequence is not readable`,
			);
			assert.equal(responses.length, 0, "Reading details submitted approval");
			if (process.env.TEDIX_SCREENSHOT_DIR) {
				await settleAnimations(page);
				await page.screenshot({
					path: `${process.env.TEDIX_SCREENSHOT_DIR}/approval-details-${width}-${theme}.png`,
				});
			}
			await page.keyboard.press("Escape");
			await context.waitFor({ state: "hidden" });
			await settleAnimations(page);
			const footer = await page
				.locator('[data-slot="card-footer"]')
				.boundingBox();
			const primaryBox = await page
				.getByRole("button", { name: "Approve", exact: true })
				.boundingBox();
			if (
				!footer ||
				!primaryBox ||
				primaryBox.y + primaryBox.height > footer.y + footer.height + 1
			)
				throw new Error("Approval actions escaped the footer");
			const submitted = page.waitForResponse(
				(response) =>
					response.url().endsWith("/workInteractions/respond") && response.ok(),
			);
			const refreshed = page.waitForResponse(
				(response) =>
					response.url().includes("/workInteractions/listInbox") &&
					response.ok(),
			);
			await page.getByRole("button", { name: "Approve", exact: true }).click();
			await submitted;
			await (await refreshed).finished();
			assert.equal(responses.length, 1, "Approval must be submitted once");
			const response = responses[0]!;
			assert.equal(response.requestId, "11111111-1111-4111-8111-111111111111");
			assert.equal(response.expectedRequestVersion, 1);
			assert.equal(
				response.body,
				"Approve tests_write.GenerateMagicLinkForTestUser for viewer@example.com.",
			);
			assert.equal(response.resolvesRequest, true);
			await waitForClosure(page, `Fictional approval ${width}`);
		}
		await page.goto(
			`${origin}/browser-tests/feed-deck-polish.html?surface=feed&theme=${theme}`,
		);
		await page.locator("article").first().waitFor();
		if (
			await page.evaluate(
				() => document.documentElement.scrollWidth > innerWidth,
			)
		)
			throw new Error(`Focus feed overflows at ${width}/${theme}`);
		const forYouCount = await page.locator("[data-focus-row]").count();
		if (forYouCount > 5)
			throw new Error("For you exceeded its first-screen item limit");
		await page.locator('[data-workspace-app-entry="activity-feed"]').focus();
		await page.keyboard.press("j");
		if (
			!(await page
				.locator("[data-focus-row]")
				.first()
				.evaluate((el) => el === document.activeElement))
		)
			throw new Error("j did not focus the first feed row");
		await page.keyboard.press("j");
		await page.keyboard.press("k");
		const story = page.locator("article").first();
		const actions = story.locator("..").locator(".focus-actions");
		const row = story.locator("..");
		await row.hover();
		const geometry = await row.evaluate((el) => {
			const actions = el.querySelector<HTMLElement>(".focus-actions")!;
			const control = el.querySelector<HTMLButtonElement>(
				'[aria-label="More actions"]',
			)!;
			return {
				padding: getComputedStyle(el).padding,
				inline: getComputedStyle(actions).display !== "none",
				count: actions.querySelectorAll("button").length,
				target: control.getBoundingClientRect().height,
			};
		});
		if (
			geometry.padding !== "10px 14px" ||
			geometry.inline !== width > 640 ||
			geometry.count !== 7 ||
			// Allow sub-pixel rounding (43.99997px) of the 44px/32px targets.
			geometry.target < (width === 390 ? 43.5 : 31.5)
		)
			throw new Error(
				`Feed row ${width}/${theme}: ${JSON.stringify(geometry)}`,
			);
		await row
			.getByRole("button", { name: "More actions", exact: true })
			.click();
		for (const name of [
			"Private note",
			"Why this update",
			"Turn into Work",
			"Pin",
			"Hide",
			"Not important",
			"Tell me earlier",
		])
			await page.getByRole("menuitem", { name, exact: true }).waitFor();
		await page.keyboard.press("Escape");
		if (width > 640) {
			const receipt = actions.getByRole("button", {
				name: "Pin",
				exact: true,
			});
			const before = await receipt.boundingBox();
			await receipt.focus();
			const after = await receipt.boundingBox();
			if (
				!before ||
				!after ||
				before.width !== after.width ||
				before.height !== after.height
			)
				throw new Error("Feed action focus changed its hit area");
		}
		const rhythm = await page.locator(".focus-feed").evaluate((el) => ({
			gap: getComputedStyle(el).gap,
			chips: [
				...el.querySelectorAll('[aria-label="Show activity from"] button'),
			].map((b) => b.textContent),
			day: el.querySelector(".ft-day-label")?.textContent,
		}));
		if (
			rhythm.gap !== "20px" ||
			rhythm.chips.join(" ") !== "All People Tedis Apps Shipped" ||
			rhythm.day !== "Today"
		)
			throw new Error(`Activity rhythm: ${JSON.stringify(rhythm)}`);
		if (width === 390) {
			await page.getByRole("button", { name: "Shipped", exact: true }).click();
			await page.getByRole("feed", { name: "Shipped activity" }).waitFor();
			// Repeated updates fold into one row each; opening them restores every record.
			await page
				.getByRole("button", { name: "Show all 12", exact: true })
				.waitFor();
			const folds = page.getByRole("button", { name: /^Show all \d+$/ });
			while (await folds.count()) await folds.first().click();
			const records = await page
				.locator("[data-focus-row]:not(.ft-group)")
				.count();
			if (records !== 17)
				throw new Error(`Shipped lost canonical fixture records: ${records}`);
			if (
				await page.getByRole("button", { name: /finished without you/ }).count()
			)
				throw new Error("Shipped hid records behind the attention budget");
			const everythingStory = page
				.getByRole("feed", { name: "Shipped activity" })
				.locator(".fd-story")
				.first();
			await everythingStory
				.getByRole("button", { name: "More actions", exact: true })
				.click();
			await page
				.getByRole("menuitem", { name: "Private note", exact: true })
				.click();
			await everythingStory
				.getByRole("textbox", { name: "Your correction", exact: true })
				.waitFor();
		}
		await page.close();
	}

	// Step: a question card fits under the toolbar, its answer field adds lines
	// on Enter and grows to a limit, and Why this keeps stats folded in a
	// narrow panel at both widths.
	for (const [width, theme] of [
		[390, "dark"],
		[1440, "light"],
	] as const) {
		const page = await browser.newPage({
			viewport: { width, height: width === 390 ? 844 : 900 },
		});
		await page.goto(
			`${origin}/browser-tests/feed-deck-polish.html?shell&surface=question&theme=${theme}`,
		);
		const answer = page.getByRole("textbox", {
			name: "Your answer",
			exact: true,
		});
		await answer.waitFor();
		await page.locator(".fd-app-toolbar").waitFor();
		await settleAnimations(page);
		const layout = await page.evaluate(() => {
			const card = document.querySelector(".fd-card")!;
			const field = card.querySelector("textarea")!;
			const style = getComputedStyle(field);
			const why = card.querySelector(".fd-card-why")!.getBoundingClientRect();
			return {
				bar: document.querySelector(".fd-app-toolbar")!.getBoundingClientRect()
					.height,
				gap:
					card.getBoundingClientRect().top -
					document.querySelector("header")!.getBoundingClientRect().bottom,
				field: field.getBoundingClientRect().height,
				min: 3 * parseFloat(style.lineHeight) + 24,
				inset: card.getBoundingClientRect().right - why.right,
				details:
					card.querySelector('[data-slot="card-header"] .fd-card-details') !==
					null,
				overflow: document.documentElement.scrollWidth > innerWidth,
			};
		});
		// The toolbar sits in the Deck column: views on one row, the search and
		// filters on a second, and the card right below.
		if (
			layout.bar > 80 ||
			layout.gap > 128 ||
			layout.field < layout.min ||
			layout.inset < 16 ||
			layout.details ||
			layout.overflow
		)
			throw new Error(
				`Round 3 geometry ${width}/${theme}: ${JSON.stringify(layout)}`,
			);
		if (
			await page
				.getByRole("button", { name: "Answer", exact: true })
				.isEnabled()
		)
			throw new Error("Empty answer enabled");
		await answer.fill("Friday works for us.");
		await answer.press("End");
		await answer.press("Enter");
		await answer.press("x");
		if (!(await answer.inputValue()).includes("\n"))
			throw new Error("Enter submitted instead of adding a newline");
		if (
			!(await page
				.getByRole("button", { name: "Answer", exact: true })
				.isEnabled())
		)
			throw new Error("Nonempty answer stayed disabled");
		await answer.fill(
			Array.from({ length: 12 }, (_, i) => `Line ${i + 1}`).join("\n"),
		);
		const grown = await answer.evaluate((el) => ({
			height: el.getBoundingClientRect().height,
			max: 8 * parseFloat(getComputedStyle(el).lineHeight) + 26,
			scroll: el.scrollHeight,
			client: el.clientHeight,
		}));
		if (
			grown.height <= layout.field ||
			grown.height > grown.max + 1 ||
			grown.scroll <= grown.client
		)
			throw new Error(`Answer growth: ${JSON.stringify(grown)}`);
		await openWhy(page);
		await page
			.getByRole("heading", {
				name: "Your decisions",
				exact: true,
			})
			.waitFor();
		// Stats stay folded until someone asks for them.
		await page
			.getByRole("button", { name: "Stats and learned rules", exact: true })
			.click();
		for (const name of [
			"Filters",
			"Keyboard shortcuts",
			"History",
			"What each choice does",
		])
			if (await page.getByRole("heading", { name, exact: true }).isVisible())
				throw new Error(`Unexpected context section: ${name}`);
		// The side panel is narrow at every width: its metric tiles keep two
		// columns and never break a word across lines.
		const attention = await page
			.getByRole("region", { name: "Decision attention", exact: true })
			.evaluate((section) => {
				const broken: string[] = [];
				const walker = document.createTreeWalker(section, NodeFilter.SHOW_TEXT);
				for (let node = walker.nextNode(); node; node = walker.nextNode())
					for (const word of (node.textContent ?? "").matchAll(/\S+/g)) {
						const range = document.createRange();
						range.setStart(node, word.index);
						range.setEnd(node, word.index + word[0].length);
						const lines = new Set(
							[...range.getClientRects()].map((rect) => Math.round(rect.top)),
						);
						if (lines.size > 1) broken.push(word[0]);
					}
				const grid = section.querySelector("dl");
				return {
					broken,
					columns: grid
						? getComputedStyle(grid).gridTemplateColumns.split(" ").length
						: 0,
				};
			});
		if (attention.broken.length > 0 || attention.columns !== 2)
			throw new Error(
				`Decision attention ${width}/${theme}: ${JSON.stringify(attention)}`,
			);
		await page.keyboard.press("Escape");
		await page
			.getByRole("button", { name: "Details for agents", exact: true })
			.click();
		await page.locator("[data-decision-context]:visible").waitFor();
		await page.close();
	}

	// Step: Approve is the only primary action, Details offers Decide for me,
	// and skipping a card keeps the progress total.
	{
		const theme = "dark";
		const preferred = await browser.newPage();
		await preferred.goto(
			`${origin}/browser-tests/feed-deck-polish.html?theme=${theme}`,
		);
		await openExamples(preferred);
		await preferred.keyboard.press("Escape");
		await preferred.locator(".fd-decision").focus();
		await preferred.keyboard.press("j");
		const fill = (selector: string) =>
			preferred
				.locator(selector)
				.first()
				.evaluate((el) => getComputedStyle(el).backgroundColor);
		const [active, delegate, approve] = await Promise.all([
			fill(".fd-filter-chip"),
			fill('[data-decision-intent="delegate"]'),
			fill('[data-decision-intent="approve"]'),
		]);
		if (delegate === approve || approve === active)
			throw new Error(`Approve must be the only primary action in ${theme}`);
		await preferred
			.getByRole("button", { name: "Details for agents", exact: true })
			.click();
		const context = preferred.locator("[data-decision-context]:visible");
		await context.getByRole("button", { name: /Decide for me/ }).waitFor();
		// Change stays on the card's action row, never in the rail.
		if (
			(await context
				.getByRole("button", { name: "Change", exact: true })
				.count()) > 0
		)
			throw new Error("Change moved into the details rail");
		await preferred.keyboard.press("Escape");
		await context.waitFor({ state: "hidden" });
		await preferred
			.locator(".fd-decision")
			.getByRole("button", { name: "Change", exact: true })
			.waitFor();
		await preferred.locator(".fd-decision").focus();
		await preferred.keyboard.press("d");
		await preferred
			.locator("[data-deck-progress] .fd-deck-meta")
			.getByText("2 of 6", { exact: true })
			.waitFor();
		if (
			(await preferred
				.getByRole("progressbar", { name: "Decision progress" })
				.getAttribute("aria-valuenow")) !== "1"
		)
			throw new Error("Skipping a card lost the stable progress total");
		await preferred.close();
	}
	// Step: an Activity decision row links to its Deck card.
	// One left edge: row text, row disclosures and the Today card share an inset,
	// and the Deck card keeps its field, actions and curation inside it.
	{
		const width = 1280;
		const theme = "light";
		const page = await browser.newPage({
			viewport: { width, height: 900 },
			colorScheme: theme,
		});
		await page.goto(
			`${origin}/browser-tests/feed-deck-polish.html?surface=feed&face=stale&today=saved&theme=${theme}`,
		);
		await page.locator(".focus-today").waitFor();
		const needs = page
			.locator("[data-focus-row] a")
			.filter({ hasText: "Needs you" })
			.first();
		await needs.waitFor();
		const feed = await page.evaluate(() => {
			const chip = document.querySelector(".focus-today-chips > *");
			return {
				chipBorder: chip ? getComputedStyle(chip).borderTopWidth : "0px",
				face: /Summary unavailable|Writing a short summary/.test(
					document.querySelector(".focus-feed")!.textContent ?? "",
				),
			};
		});
		if (
			!(await needs.getAttribute("href"))?.startsWith(
				"/work?tab=needs-you&type=decisions#card=",
			) ||
			feed.chipBorder !== "0px" ||
			feed.face
		)
			throw new Error(
				`Activity decision pointer ${width}/${theme}: ${JSON.stringify(feed)}`,
			);
		await page.goto(
			`${origin}/browser-tests/feed-deck-polish.html?shell&surface=question&theme=${theme}`,
		);
		// Not useful lives in the card's "⋯" menu; its control stays mounted in the row.
		await page
			.locator("[data-deck-not-useful]")
			.first()
			.waitFor({ state: "attached" });
		await page.getByRole("textbox", { name: "Your answer" }).focus();
		await settleAnimations(page);
		const deck = await page.evaluate(() => {
			const card = document.querySelector(".fd-deck-current .fd-card")!;
			const box = card.getBoundingClientRect();
			const field = card.querySelector("textarea")!;
			const fieldBox = field.getBoundingClientRect();
			const content = card
				.querySelector('[data-slot="card-content"]')!
				.getBoundingClientRect();
			const text = card
				.querySelector('[data-slot="card-title"]')!
				.getBoundingClientRect();
			const style = getComputedStyle(field);
			const row = card.querySelector("[data-decision-actions]")!;
			const quiet = [
				...row.querySelectorAll<HTMLElement>(
					":scope > button:not([data-decision-intent], .fd-action-more), [data-deck-not-useful] button, .fd-card-why button",
				),
			]
				.filter((b) => b.getClientRects().length)
				.map((b) => ({
					height: b.getBoundingClientRect().height,
					size: getComputedStyle(b).fontSize,
				}));
			const primary = row.querySelector<HTMLElement>(
				'[data-decision-intent="approve"]',
			)!;
			const header = card.querySelector('[data-slot="card-description"]')!;
			return {
				curations: document.querySelectorAll("[data-deck-not-useful]").length,
				curationInRow: row.querySelector("[data-deck-not-useful]") !== null,
				// The field's ring (1px outside its box) stays inside the scroll clip.
				fieldClipped: fieldBox.bottom + 1 > content.bottom,
				fieldLeft: fieldBox.left - text.left,
				focusOutline: style.outlineStyle,
				quiet,
				primaryMuted:
					getComputedStyle(primary).backgroundColor ===
					getComputedStyle(
						row.querySelector("button:not([data-decision-intent])") ?? primary,
					).backgroundColor,
				// A resting stack never shows the next card's edge.
				peek: (() => {
					const stack = document.querySelector(".fd-decision-stack")!;
					stack.setAttribute("data-has-next", "true");
					return getComputedStyle(stack, "::before").opacity;
				})(),
				byline: /\s{2}/.test(
					header.textContent!.replace(/\u00a0/g, " ").replace("Details", ""),
				),
				inCard: box.bottom >= row.getBoundingClientRect().bottom,
			};
		});
		if (
			deck.curations !== 1 ||
			!deck.curationInRow ||
			deck.fieldClipped ||
			Math.abs(deck.fieldLeft) > 1 ||
			deck.focusOutline !== "none" ||
			new Set(deck.quiet.map((b) => `${b.height}/${b.size}`)).size !== 1 ||
			deck.primaryMuted ||
			deck.peek !== "0" ||
			deck.byline ||
			!deck.inCard
		)
			throw new Error(`Deck card ${width}/${theme}: ${JSON.stringify(deck)}`);
		await page.close();
	}
	// Step: when some sources fail, a notice in the card column retries each
	// failed source and stays until every one has loaded.
	const retry = await browser.newPage({
		viewport: { width: 2000, height: 1000 },
	});
	await retry.route("**/api/rpc/learningFeedback/listInteractions**", (route) =>
		route.fulfill({ json: { json: { events: [] } } }),
	);
	await retry.route("**/api/rpc/learningFeedback/model**", (route) =>
		route.fulfill({
			json: {
				json: learnDecisions({
					organizationId: "fictional-pine",
					personId: "fictional-person",
					events: [],
					now: new Date(),
				}),
			},
		}),
	);
	await retry.route("**/api/rpc/workApprovals/listInbox**", (route) =>
		route.fulfill({
			json: {
				json: {
					data: [],
					hasMore: false,
					nextCursor: null,
					observedAt: new Date().toISOString(),
				},
			},
		}),
	);
	await retry.route("**/api/rpc/tediApprovals/list**", (route) =>
		route.fulfill({
			json: {
				json: {
					data: [],
					pagination: { limit: 50, offset: 0, total: 0, hasMore: false },
				},
			},
		}),
	);
	let olderFails = true;
	let approvalFails = true;
	let approvalRetry: Promise<void> | undefined;
	let olderReads = 0;
	let approvalReads = 0;
	const existingQuestion = WorkInteractionInboxRowSchema.parse({
		request: {
			id: "11111111-1111-4111-8111-111111111111",
			orgId: "11111111-1111-4111-8111-111111111111",
			workItemId: null,
			caseId: null,
			projectId: null,
			kind: "question",
			subject: "Which delivery date should we offer?",
			prompt:
				"We will use your date in the draft reply. Friday leaves time to check the order before dispatch.",
			requestedFromType: "user",
			requestedFromId: "fictional-person",
			creatorType: "external_agent",
			creatorId: "codex",
			creatorSessionId: null,
			state: "open",
			requestedAt: new Date().toISOString(),
			dueAt: null,
			expiresAt: null,
			resolvedAt: null,
			version: 1,
			metadata: { decisionClass: "opportunity.customer_delivery" },
		},
		effectiveState: "open",
		canRespond: true,
		canCancel: false,
		workItem: null,
		responseCount: 0,
		askedBy: "Codex session",
	});
	await retry.route(
		"**/api/rpc/workInteractions/listInbox**",
		async (route) => {
			const request = route.request();
			const url = new URL(request.url());
			const input =
				request.method() === "GET"
					? (JSON.parse(url.searchParams.get("data") ?? "{}").json ?? {})
					: (request.postDataJSON()?.json ?? {});
			if (input.cursor) olderReads++;
			if (input.decisionKind) approvalReads++;
			if (input.decisionKind && approvalFails) await approvalRetry;
			if ((input.cursor && olderFails) || (input.decisionKind && approvalFails))
				return route.fulfill({ status: 503, body: "Temporary source failure" });
			const firstPage = !input.cursor && !input.decisionKind;
			return route.fulfill({
				json: {
					json: {
						data: firstPage ? [existingQuestion] : [],
						hasMore: firstPage,
						nextCursor: firstPage
							? {
									at: existingQuestion.request.requestedAt,
									id: existingQuestion.request.id,
								}
							: null,
						observedAt: new Date().toISOString(),
					},
				},
			});
		},
	);
	await retry.goto(
		`${origin}/browser-tests/feed-deck-polish.html?shell&surface=question&retry&motion=reduced`,
	);
	const banner = retry
		.getByRole("status")
		.filter({ hasText: "Some items couldn't load" });
	await banner.waitFor();
	await retry.locator(".fd-decision").waitFor();
	const bannerBox = (await banner.boundingBox())!;
	const cardBox = (await retry.locator(".fd-decision").boundingBox())!;
	if (
		Math.abs(bannerBox.x - cardBox.x) > 1 ||
		Math.abs(bannerBox.width - cardBox.width) > 1
	)
		throw new Error("Source error notice is outside the card column");
	if (await retry.getByRole("alert").count())
		throw new Error("Partial source failure rendered a full error banner");
	if (process.env.TEDIX_SCREENSHOT_DIR)
		await retry.screenshot({
			path: `${process.env.TEDIX_SCREENSHOT_DIR}/work-rail-error-before-retry.png`,
		});
	olderFails = false;
	let releaseApprovalRetry!: () => void;
	approvalRetry = new Promise((resolve) => {
		releaseApprovalRetry = resolve;
	});
	const partialRetry = retry.waitForResponse(
		(response) =>
			response.url().includes("/workInteractions/listInbox") &&
			response.status() === 503,
	);
	await banner.getByRole("button", { name: "Retry" }).click();
	await banner
		.getByRole("button", { name: "Retry" })
		.waitFor({ state: "hidden" });
	releaseApprovalRetry();
	await (await partialRetry).finished();
	await banner.getByRole("button", { name: "Retry" }).waitFor();
	if (olderReads < 2 || approvalReads < 1 || !(await banner.isVisible()))
		throw new Error(
			"Retry skipped a source or cleared while another source still failed",
		);
	approvalFails = false;
	await banner.getByRole("button", { name: "Retry" }).click();
	await banner.waitFor({ state: "hidden" });
	if (process.env.TEDIX_SCREENSHOT_DIR)
		await retry.screenshot({
			path: `${process.env.TEDIX_SCREENSHOT_DIR}/work-rail-error-after-retry.png`,
		});
	await retry.close();
	// Step: a touch swipe moves the card and finishes the practice choice.
	const touch = await browser.newPage({
		viewport: { width: 390, height: 844 },
		isMobile: true,
		hasTouch: true,
	});
	await touch.goto(`${origin}/browser-tests/feed-deck-polish.html?cards=one`);
	await openExamples(touch);
	await touch.keyboard.press("Escape");
	const touchTitle = touch.locator('[data-slot="card-title"]');
	await touchTitle.scrollIntoViewIfNeeded();
	await settleAnimations(touch);
	const touchBox = (await touchTitle.boundingBox())!;
	const cdp = await touch.context().newCDPSession(touch);
	const point = { x: touchBox.x + 25, y: touchBox.y + 20 };
	await cdp.send("Input.dispatchTouchEvent", {
		type: "touchStart",
		touchPoints: [point],
	});
	for (let i = 1; i <= 8; i++)
		await cdp.send("Input.dispatchTouchEvent", {
			type: "touchMove",
			touchPoints: [{ x: point.x + i * 14, y: point.y }],
		});
	if (
		(await touch.locator(".fd-decision").getAttribute("data-dragging")) !==
		"true"
	)
		throw new Error("Touch drag lost physical feedback");
	await cdp.send("Input.dispatchTouchEvent", {
		type: "touchEnd",
		touchPoints: [],
	});
	await touch
		.waitForFunction(() =>
			document.body.textContent?.includes("1 practice choice"),
		)
		.catch((error) => {
			throw new Error("Touch swipe did not finish", { cause: error });
		});
	await waitForClosure(touch, "Touch practice");
	await touch.close();
	// Step: system and in-app reduced motion show closure at once and keep the
	// card still under mouse and touch drags.
	const reduced = await browser.newPage({ reducedMotion: "reduce" });
	await reduced.goto(`${origin}/browser-tests/feed-deck-polish.html`);
	await waitForClosure(reduced, "System reduced motion");
	if (
		(await reduced
			.locator(".fd-closure-mark path")
			.evaluate((el) => getComputedStyle(el).animationName)) !== "none"
	)
		throw new Error("Reduced motion closure still animates");
	await reduced.close();
	const explicitReduced = await browser.newPage({
		reducedMotion: "no-preference",
		viewport: { width: 390, height: 844 },
		isMobile: true,
		hasTouch: true,
	});
	await explicitReduced.goto(
		`${origin}/browser-tests/feed-deck-polish.html?motion=reduced&cards=one`,
	);
	await waitForClosure(explicitReduced, "Explicit reduced motion");
	const closureMotion = await explicitReduced
		.locator(".fd-closure")
		.evaluate((el) => ({
			animation: getComputedStyle(el).animationName,
			tick: getComputedStyle(el.querySelector("path")!).animationName,
			opacity: getComputedStyle(el).opacity,
		}));
	if (
		closureMotion.animation !== "none" ||
		closureMotion.tick !== "none" ||
		closureMotion.opacity !== "1"
	)
		throw new Error(
			`Explicit reduced motion must show closure immediately: ${JSON.stringify(closureMotion)}`,
		);
	await openExamples(explicitReduced);
	await explicitReduced.keyboard.press("Escape");
	const explicitBox = (await explicitReduced
		.locator('[data-slot="card-title"]')
		.boundingBox())!;
	await explicitReduced.mouse.move(explicitBox.x + 20, explicitBox.y + 20);
	await explicitReduced.mouse.down();
	await explicitReduced.mouse.move(explicitBox.x + 55, explicitBox.y + 20, {
		steps: 4,
	});
	if (
		(await explicitReduced
			.locator(".fd-decision")
			.getAttribute("data-dragging")) !== "false"
	)
		throw new Error("Explicit reduced motion still moves the card");
	await explicitReduced.mouse.up();
	const reducedCdp = await explicitReduced
		.context()
		.newCDPSession(explicitReduced);
	const reducedPoint = { x: explicitBox.x + 20, y: explicitBox.y + 20 };
	await reducedCdp.send("Input.dispatchTouchEvent", {
		type: "touchStart",
		touchPoints: [reducedPoint],
	});
	for (let i = 1; i <= 8; i++)
		await reducedCdp.send("Input.dispatchTouchEvent", {
			type: "touchMove",
			touchPoints: [{ x: reducedPoint.x + i * 14, y: reducedPoint.y }],
		});
	const reducedCard = await explicitReduced
		.locator(".fd-decision")
		.evaluate((el) => ({
			transform: getComputedStyle(el).transform,
			animation: getComputedStyle(el).animationName,
			transition: getComputedStyle(el).transitionDuration,
		}));
	if (
		reducedCard.transform !== "none" ||
		reducedCard.animation !== "none" ||
		reducedCard.transition !== "0s"
	)
		throw new Error(`Reduced touch drag moved: ${JSON.stringify(reducedCard)}`);
	await reducedCdp.send("Input.dispatchTouchEvent", {
		type: "touchEnd",
		touchPoints: [],
	});
	await explicitReduced
		.getByText("1 practice choices in this preview.", { exact: true })
		.waitFor();
	await explicitReduced.close();
	// Step: a session card names its harness without opaque IDs, and a failed
	// save leaves the card visible with an alert.
	const failed = await browser.newPage({
		viewport: { width: 390, height: 844 },
	});
	await failed.goto(
		`${origin}/browser-tests/feed-deck-polish.html?surface=motion-failure`,
	);
	const proposer = failed.locator(".fd-proposer p[title]");
	if (
		(await proposer.textContent()) !== "Codex" ||
		(await proposer.getAttribute("title")) !== "Codex" ||
		(await failed.locator('[data-harness-mark="codex"]').count()) !== 1
	)
		throw new Error(
			"Session identity must use the structured harness and hide opaque IDs",
		);
	if (
		await failed.evaluate(
			() => document.documentElement.scrollWidth > window.innerWidth,
		)
	)
		throw new Error("Session proposer overflowed the phone viewport");
	await failed.getByRole("button", { name: "Approve", exact: true }).click();
	await failed.getByRole("alert").waitFor();
	await failed
		.waitForFunction(
			() =>
				getComputedStyle(document.querySelector(".fd-decision")!).opacity ===
				"1",
		)
		.catch((error) => {
			throw new Error("Failed save left the card invisible", {
				cause: error,
			});
		});
	await failed.close();
	console.log(
		"Feed and Deck: topbar context Sheets, stable main column, custom palettes, retry recovery, drag/spring-back, timeline and reduced motion passed.",
	);
} finally {
	await browser?.close();
	await server.stop();
}
