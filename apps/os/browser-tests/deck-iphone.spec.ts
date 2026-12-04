import { startFixtureServer } from "./fixture-server";
import { settleAnimations } from "./deck-controls";
import assert from "node:assert/strict";
import { devices, webkit, type Browser, type Page } from "playwright";

// Journey: a person opens the Work Deck on an iPhone (Safari) and reviews a
// yes/no card; the lean card keeps one meta line and one action row, and when
// the software keyboard opens the card keeps its size and the Feed/Deck bar
// stays at the bottom. WebKit only: iOS shrinks just the visual viewport for
// its keyboard, which once collapsed the card to 42px and lifted the bar.
const server = await startFixtureServer("/work?view=deck");
const { origin } = server;
const shots = process.env.TEDIX_SCREENSHOT_DIR;
const MIN_CARD_HEIGHT = 240;

/** Geometry the Deck must keep at any viewport. */
function measure(page: Page) {
	return page.evaluate(() => {
		const card = document.querySelector<HTMLElement>(
			".fd-deck-current .fd-card",
		)!;
		const cardBox = card.getBoundingClientRect();
		const footer = card.querySelector<HTMLElement>(
			'[data-slot="card-footer"]',
		)!;
		const footerBox = footer.getBoundingClientRect();
		const body = card.querySelector<HTMLElement>('[data-slot="card-content"]')!;
		const nav = document.querySelector<HTMLElement>(
			'[data-slot="bottom-nav"]',
		)!;
		const failures: string[] = [];
		if (
			footerBox.top < cardBox.top - 1 ||
			footerBox.bottom > cardBox.bottom + 1
		)
			failures.push(
				`footer ${footerBox.top}-${footerBox.bottom} outside card ${cardBox.top}-${cardBox.bottom}`,
			);
		// The Decisions layout places the actions above or below the request.
		const bodyBox = body.getBoundingClientRect();
		const actionsLead = Boolean(
			footer.compareDocumentPosition(body) & Node.DOCUMENT_POSITION_FOLLOWING,
		);
		if (
			actionsLead
				? bodyBox.top < footerBox.bottom - 1
				: bodyBox.bottom > footerBox.top + 1
		)
			failures.push("card body runs into the footer");
		if (bodyBox.bottom > cardBox.bottom + 1)
			failures.push("card body runs past the card");
		// "Tedix · 19h ago", "Details", the actions and "Not useful" never overlap.
		const pieces = [
			...card.querySelectorAll<HTMLElement>(
				'[data-slot="card-description"] > *, [data-slot="card-footer"] button, [data-slot="card-footer"] a',
			),
		]
			.filter((node) => node.getClientRects().length)
			.map((node) => ({
				name: (node.textContent ?? node.tagName).trim().slice(0, 24),
				box: node.getBoundingClientRect(),
			}))
			.filter(({ box }) => box.width > 0 && box.height > 0);
		for (const [index, a] of pieces.entries()) {
			if (a.box.bottom > cardBox.bottom + 1 || a.box.top < cardBox.top - 1)
				failures.push(`${a.name} outside the card`);
			for (const b of pieces.slice(index + 1)) {
				const overlapX =
					Math.min(a.box.right, b.box.right) - Math.max(a.box.left, b.box.left);
				const overlapY =
					Math.min(a.box.bottom, b.box.bottom) - Math.max(a.box.top, b.box.top);
				if (overlapX > 1 && overlapY > 1)
					failures.push(`${a.name} overlaps ${b.name}`);
			}
		}
		// Hit-test the bar so an ancestor clipping it at the keyboard edge fails too.
		const navBox = nav.getBoundingClientRect();
		const hit = document.elementFromPoint(
			navBox.left + navBox.width / 3,
			navBox.bottom - 4,
		);
		if (!hit || !nav.contains(hit))
			failures.push("Feed/Deck bar is covered or clipped");
		// The quick-chat launcher floats above the bar, never on the Deck tab.
		const launcher = document
			.querySelector("[data-tedix-widget]")
			?.shadowRoot?.querySelector(".tedix-launcher")
			?.getBoundingClientRect();
		if (launcher && launcher.height && launcher.bottom > navBox.top - 8)
			failures.push(
				`chat launcher ends at ${launcher.bottom}, bar starts at ${navBox.top}`,
			);
		const active = document.activeElement;
		return {
			failures,
			cardHeight: cardBox.height,
			navBottom: nav.getBoundingClientRect().bottom,
			layoutHeight: document.documentElement.clientHeight,
			focused:
				active && active !== document.body
					? `${active.tagName} ${active.getAttribute("aria-label") ?? active.textContent?.slice(0, 30)}`
					: null,
		};
	});
}

/*
 * WebKit lays the card out on fractional pixels, so the same card can measure
 * just over one pixel apart between two samples. Allow that rounding and
 * nothing more: a keyboard resize or an unfinished animation moves it further.
 */
const LAYOUT_ROUNDING_TOLERANCE = 1.5;

/*
 * The live iPhone report: an overdue yes/no question that also expires later,
 * whose consequence was clipped mid-sentence. The first sample card is
 * rewritten into that shape on the wire.
 */
const LIVE_CARD = "000000a7-0000-4000-8000-000000000001";
const now = Date.now();
const presentation = {
	version: 2,
	generatedAt: new Date(now - 26 * 3_600_000).toISOString(),
	title: "Keep dark-factory private?",
	context: "Nobody can check the repository for secrets yet.",
	body: "If yes, dark-factory stays private while safety checks run and nobody outside the team can read or clone it.",
	recommendation: "Publishing before the check could expose credentials.",
};
type Row = Record<string, unknown>;
function liveRequest(request: Row) {
	if (request?.id !== LIVE_CARD) return;
	const metadata = { ...(request.metadata as Row) };
	delete metadata.decisionDeck;
	Object.assign(request, {
		kind: "question",
		subject: "Keep dark-factory private while it cannot be checked?",
		dueAt: new Date(now - 23 * 3_600_000).toISOString(),
		expiresAt: new Date(now + 6 * 86_400_000).toISOString(),
		metadata: { ...metadata, cardPresentation: presentation },
	});
}
function liveDeckCard(card: Row) {
	if (card?.id !== LIVE_CARD) return;
	liveRequest((card.interaction as Row)?.request as Row);
	Object.assign(card, {
		kind: "question",
		decision: null,
		presentation,
		dueAt: new Date(now - 23 * 3_600_000).toISOString(),
	});
}

/** The lean phone Deck: one meta line, one date, a whole consequence, one action row. */
async function leanDeck(page: Page) {
	const failures: string[] = [];
	const meta = await page.evaluate(() => {
		const progress = document.querySelector<HTMLElement>(
			"[data-deck-progress]",
		)!;
		const line = progress.querySelector<HTMLElement>(".fd-deck-meta")!;
		const track = progress.querySelector<HTMLElement>(
			'[data-slot="progress-track"], [role="progressbar"] > *',
		);
		const card = document.querySelector<HTMLElement>(
			".fd-deck-current .fd-card",
		)!;
		const between = [...document.querySelectorAll<HTMLElement>(".fd-deck > *")]
			.filter(
				(node) =>
					node.getClientRects().length &&
					node.getBoundingClientRect().bottom <=
						card.getBoundingClientRect().top + 1 &&
					node.getBoundingClientRect().top >=
						progress.getBoundingClientRect().top - 1 &&
					!node.contains(progress),
			)
			.map((node) => node.className);
		return {
			text: line.innerText,
			height: line.getBoundingClientRect().height,
			track: track?.getBoundingClientRect().height ?? 0,
			between,
			cardText: card.innerText,
		};
	});
	if (meta.height > 28) failures.push(`meta line is ${meta.height}px tall`);
	if (meta.track > 2) failures.push(`progress bar is ${meta.track}px thick`);
	if (meta.between.length)
		failures.push(`rows between meta and card: ${meta.between.join(", ")}`);
	if (!/Overdue since/.test(meta.text))
		failures.push(`meta line lacks the deadline: ${meta.text}`);
	if (/drafted, not sent/i.test(meta.text))
		failures.push("stale-draft group is still on the Deck");
	const dates = `${meta.text}\n${meta.cardText}`.match(
		/\b(?:Due|Overdue since|Expires)\b/g,
	);
	if (dates?.length !== 1)
		failures.push(`expected one date, saw ${dates?.join(", ")}`);

	const card = page.locator(".fd-deck-current .fd-card");
	// The face never waits: no skeleton or writing status, and no "More" clamp.
	if (await card.locator('[data-slot="skeleton"], [aria-busy="true"]').count())
		failures.push("the card face shows a waiting state");
	if (await card.getByRole("button", { name: "More", exact: true }).count())
		failures.push("the card face still clamps behind More");

	const row = await card.locator("[data-decision-actions]").evaluate((node) => {
		const visible = [...node.children].filter(
			(child) =>
				(child as HTMLElement).getClientRects().length &&
				getComputedStyle(child).visibility !== "hidden",
		) as HTMLElement[];
		return {
			buttons: visible
				.filter((child) => !child.classList.contains("fd-action-more"))
				.map((child) => ({
					text: child.innerText.trim(),
					top: child.getBoundingClientRect().top,
					primary: child.dataset.decisionIntent === "approve",
				})),
			more: visible.find((child) => child.classList.contains("fd-action-more"))
				? visible
						.find((child) => child.classList.contains("fd-action-more"))!
						.getBoundingClientRect().top
				: null,
			textarea: Boolean(
				document.querySelector(".fd-deck-current textarea")?.getClientRects()
					.length,
			),
		};
	});
	// The primary, then outcomes (Change…, Not now, Decide for me) on one more row.
	if (row.buttons.length > 4)
		failures.push(
			`${row.buttons.length} visible actions: ${row.buttons.map((b) => b.text).join(", ")}`,
		);
	if (row.more === null) failures.push("no ⋯ overflow on the action row");
	const secondary = [
		...row.buttons.filter((b) => !b.primary).map((b) => b.top),
		row.more ?? 0,
	];
	if (Math.max(...secondary) - Math.min(...secondary) > 4)
		failures.push("outcome actions wrap past one row");
	for (const label of ["Reviewed", "No / Not needed", "Not useful", "Later"])
		if (row.buttons.some((b) => b.text === label))
			failures.push(`ambiguous ${label} button in the row`);
	const primary = row.buttons.find((b) => b.primary)?.text;
	if (primary !== "Keep private")
		failures.push(`yes/no primary reads "${primary}"`);
	// A yes/no question keeps a one-line optional answer on the card.
	if (
		row.textarea &&
		(await card.locator("textarea").getAttribute("placeholder")) !==
			"Or write your own answer…"
	)
		failures.push("a yes/no question shows a required answer box");
	if (
		(await page
			.getByText("Not useful", { exact: true })
			.locator("visible=true")
			.count()) > 1
	)
		failures.push("Not useful shows more than once");

	await card.getByRole("button", { name: "More actions" }).click();
	const menu = page.getByRole("menu");
	await menu.getByRole("menuitem").first().waitFor();
	for (const item of ["Give feedback", "Not useful", "Why am I seeing this"])
		if (
			(await menu
				.getByRole("menuitem")
				.filter({ hasText: new RegExp(`^${item}$`) })
				.count()) !== 1
		)
			failures.push(
				`overflow lacks ${item}: ${(await menu.getByRole("menuitem").allInnerTexts()).join(", ")}`,
			);
	await page.keyboard.press("Escape");
	await menu.waitFor({ state: "hidden" });
	return failures;
}

let browser: Browser | undefined;
try {
	browser = await webkit.launch({ headless: true });
	const size = "375x667";
	const colorScheme = "dark";
	const device = devices["iPhone 8"];
	const label = `${size} ${colorScheme}`;
	const context = await browser.newContext({
		...device,
		colorScheme,
		reducedMotion: "reduce",
	});
	await context.addInitScript(
		(theme) => localStorage.setItem("tedix-os-theme", theme),
		colorScheme,
	);
	const page = await context.newPage();
	await page.route(
		/\/api\/rpc\/(?:workInteractions\/(?:listInbox|get)|attention\/(?:getDeckCard|listDeckCards))/,
		async (route) => {
			const response = await route.fetch();
			const body = (await response.json()) as { json?: Row };
			const data = body.json;
			if (data) {
				for (const row of (data.data as Row[] | undefined) ?? [])
					liveRequest(row.request as Row);
				for (const card of (data.cards as Row[] | undefined) ?? [])
					liveDeckCard(card);
				liveRequest(data.request as Row);
				liveDeckCard(data);
			}
			await route.fulfill({ response, json: body });
		},
	);
	await page.goto(`${origin}/work?view=deck`);
	// Vite can render the lazy Deck before the global stylesheet has applied.
	await page.waitForFunction(
		() => getComputedStyle(document.documentElement).letterSpacing !== "normal",
	);
	await page.locator(".fd-deck-current .fd-card").waitFor();
	await page.locator('[data-slot="card-footer"]').first().waitFor();
	// The launcher marks <html> last; measure once it has fully mounted.
	await page.waitForFunction(
		() =>
			document.documentElement.hasAttribute("data-quick-chat-launcher") &&
			document
				.querySelector("[data-tedix-widget]")
				?.shadowRoot?.querySelector(".tedix-launcher")
				?.getBoundingClientRect().height,
	);
	await settleAnimations(page, ".fd-deck");

	const loaded = await measure(page);
	assert.equal(loaded.focused, null, `${label}: focused on load`);
	assert.deepEqual(loaded.failures, [], `${label}: card layout on load`);
	assert(
		loaded.cardHeight >= MIN_CARD_HEIGHT,
		`${label}: card only ${loaded.cardHeight}px tall`,
	);
	assert(
		Math.abs(loaded.navBottom - loaded.layoutHeight) <
			LAYOUT_ROUNDING_TOLERANCE,
		`${label}: Feed/Deck bar ends at ${loaded.navBottom}, viewport ${loaded.layoutHeight}`,
	);
	if (shots)
		await page.screenshot({
			path: `${shots}/deck-${size}-${colorScheme}.png`,
		});
	// CI can sample an entrance animation after the old fixed delay.
	await page.locator(".fd-deck-current .fd-card").evaluate((card) => {
		card.animate([{ transform: "scale(0.98)" }, { transform: "none" }], {
			duration: 1_000,
		});
	});
	await settleAnimations(page, ".fd-deck");
	const animated = await measure(page);
	assert(
		Math.abs(animated.cardHeight - loaded.cardHeight) <
			LAYOUT_ROUNDING_TOLERANCE,
		`${label}: measured an unfinished card animation ${loaded.cardHeight} -> ${animated.cardHeight}`,
	);
	// Lean phone card: one meta line, one date, one action row, ⋯ overflow.
	assert.deepEqual(await leanDeck(page), [], `${label}: lean Deck`);
	if (shots) {
		await page
			.locator(".fd-deck-current .fd-card")
			.getByRole("button", { name: "More actions" })
			.click();
		await page.getByRole("menu").waitFor();
		await page.screenshot({
			path: `${shots}/deck-menu-${size}-${colorScheme}.png`,
		});
		await page.keyboard.press("Escape");
		await page.getByRole("menu").waitFor({ state: "hidden" });
	}
	await page.locator(".fd-decision").first().blur();
	await settleAnimations(page, ".fd-deck");
	// "More" may have opened the consequence; the keyboard compares against this.
	const reference = await measure(page);

	// The iOS keyboard: the layout viewport stays, the visual viewport shrinks and pans.
	await page.evaluate(() => {
		const viewport = window.visualViewport!;
		const height = Math.round(innerHeight * 0.55);
		Object.defineProperty(viewport, "height", {
			configurable: true,
			get: () => height,
		});
		Object.defineProperty(viewport, "offsetTop", {
			configurable: true,
			get: () => 40,
		});
		viewport.dispatchEvent(new Event("resize"));
		viewport.dispatchEvent(new Event("scroll"));
	});
	await settleAnimations(page, ".fd-deck");
	const keyboard = await measure(page);
	assert.deepEqual(
		keyboard.failures,
		[],
		`${label}: card layout with keyboard`,
	);
	assert(
		Math.abs(keyboard.cardHeight - reference.cardHeight) <
			LAYOUT_ROUNDING_TOLERANCE,
		`${label}: keyboard resized the card ${reference.cardHeight} -> ${keyboard.cardHeight}`,
	);
	assert(
		Math.abs(keyboard.navBottom - keyboard.layoutHeight) <
			LAYOUT_ROUNDING_TOLERANCE,
		`${label}: keyboard lifted the Feed/Deck bar to ${keyboard.navBottom}`,
	);
	if (shots)
		await page.screenshot({
			path: `${shots}/after-keyboard-${size}-${colorScheme}.png`,
		});

	// A browser that shrinks the layout viewport for its keyboard still keeps a usable card.
	await page.setViewportSize({ width: device.viewport.width, height: 360 });
	await settleAnimations(page, ".fd-deck");
	const short = await measure(page);
	assert.deepEqual(short.failures, [], `${label}: card layout at 360px`);
	assert(
		short.cardHeight >= MIN_CARD_HEIGHT,
		`${label}: card only ${short.cardHeight}px tall at 360px`,
	);
	// Wider glyphs (CI's Linux fonts) wrap the action row onto two lines.
	await page.addStyleTag({
		content:
			".fd-deck-current [data-decision-actions] > button { padding-inline: 1.6rem !important }",
	});
	await settleAnimations(page, ".fd-deck");
	const wrapped = await measure(page);
	assert.deepEqual(
		wrapped.failures,
		[],
		`${label}: card layout at 360px with a wrapped action row`,
	);
	// Drop route handlers first: a request still in flight must not
	// reach route.fetch() after the context is gone.
	await page.unrouteAll({ behavior: "ignoreErrors" });
	await context.close();
	console.log(`PASS ${label}`);
} finally {
	await browser?.close();
	await server.stop();
}
