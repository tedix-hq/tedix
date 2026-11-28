import { startFixtureServer } from "./fixture-server";
import { openExamples } from "./deck-controls";
import { chromium } from "playwright";
import assert from "node:assert/strict";

const server = await startFixtureServer("/browser-tests/deck-viewport.html");
const { origin } = server;
let browser;
try {
	browser = await chromium.launch({ headless: true });
	const page = await browser.newPage();
	for (const [width, height, colorScheme] of [
		[1280, 720, "light"],
		[312, 675, "dark"], // 390 × 844 in a browser at 125% zoom.
	] as const) {
		await page.setViewportSize({ width, height });
		await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
		await page.goto(`${origin}/browser-tests/deck-viewport.html`);
		await page.locator("[data-decision-actions]").waitFor();
		await page.evaluate(() => document.fonts.ready);
		// Simulate a published organization accent, which must win in both modes.
		await page.evaluate((mode) => {
			document.documentElement.classList.toggle("dark", mode === "dark");
			document.documentElement.style.setProperty("--primary", "#2463eb");
			document.documentElement.style.setProperty(
				"--card",
				mode === "dark" ? "#1e1a2f" : "#ececf3",
			);
			document.documentElement.style.setProperty(
				"--primary-foreground",
				"#ffffff",
			);
		}, colorScheme);
		async function check(stage: string) {
			await page.evaluate(() =>
				Promise.all(
					document
						.getAnimations()
						.map((animation) => animation.finished.catch(() => {})),
				),
			);
			await page.evaluate(
				() =>
					new Promise<void>((resolve) =>
						requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
					),
			);
			// Every body element must be scrollable fully above the reserved footer.
			const overlap = await page.evaluate(() => {
				const card = document.querySelector(".fd-card")!;
				const body = card.querySelector<HTMLElement>(
					'[data-slot="card-content"]',
				)!;
				const footer = card.querySelector<HTMLElement>(
					'[data-slot="card-footer"]',
				)!;
				const boundary = footer.getBoundingClientRect();
				const bodyRect = body.getBoundingClientRect();
				const failures: string[] = [];
				const frame = card.closest(".fd-decision")!.getBoundingClientRect();
				const why = card.querySelector(".fd-card-why");
				if (!why || !footer.contains(why))
					failures.push("Why this is outside the card action row");
				if (Math.abs(frame.bottom - card.getBoundingClientRect().bottom) > 1)
					failures.push("focus frame does not match the card surface");
				const stack = card
					.closest(".fd-decision-stack")!
					.getBoundingClientRect();
				if (stack.bottom > frame.bottom + 16)
					failures.push("stack leaves empty space below card");
				if (boundary.bottom > card.getBoundingClientRect().bottom + 1)
					failures.push("footer outside card");
				// The Decisions layout places the actions above or below the request.
				const actionsLead = Boolean(
					footer.compareDocumentPosition(body) &
					Node.DOCUMENT_POSITION_FOLLOWING,
				);
				const cardRect = card.getBoundingClientRect();
				if (
					actionsLead
						? bodyRect.top < boundary.bottom - 1
						: bodyRect.bottom > boundary.top + 1
				)
					failures.push("body overlaps footer");
				if (bodyRect.bottom > cardRect.bottom + 1)
					failures.push("body runs past the card");
				// Body content must scroll fully into view, clear of the actions.
				const visibleBottom = actionsLead
					? Math.min(bodyRect.bottom, cardRect.bottom)
					: boundary.top;
				const heading = card.querySelector('[data-slot="card-header"]')!;
				if (heading.getBoundingClientRect().bottom > bodyRect.top + 1)
					failures.push("body overlaps heading");
				for (const node of body.querySelectorAll<HTMLElement>(
					"button, input, textarea, a, p, summary",
				)) {
					if (!node.getClientRects().length) continue;
					node.scrollIntoView({ block: "end" });
					const rect = node.getBoundingClientRect();
					if (
						rect.bottom > visibleBottom + 1 ||
						(actionsLead &&
							rect.height <= bodyRect.height &&
							rect.top < boundary.bottom - 1)
					)
						failures.push(node.textContent ?? node.tagName);
					if (
						node.matches("button, input") &&
						rect.height <= bodyRect.height &&
						rect.top < bodyRect.top - 1
					)
						failures.push(
							`control clipped above: ${node.textContent ?? node.tagName}`,
						);
				}
				body.scrollTop = body.scrollHeight;
				for (const button of document.querySelectorAll(
					".fd-deck-current button",
				)) {
					if (button.textContent === "Later" && !footer.contains(button))
						failures.push("Later outside card footer");
				}
				return failures;
			});
			assert.deepEqual(
				overlap,
				[],
				`${width}x${height} ${colorScheme} ${stage}: footer overlap`,
			);
			const result = await page.evaluate(() => {
				const card = document.querySelector(".fd-card")!;
				const actions = [
					...document.querySelectorAll("[data-decision-actions] button"),
				]
					.filter((node) => node.getClientRects().length)
					.map((node) => {
						const r = node.getBoundingClientRect();
						return {
							top: r.top,
							bottom: r.bottom,
							left: r.left,
							right: r.right,
						};
					});
				return {
					actions,
					title: document.querySelector("[data-slot=card-title]")!.textContent!,
					proposer: document.querySelector(".fd-proposer")!.textContent!,
					harness: document
						.querySelector(".fd-proposer [data-harness-mark]")
						?.getAttribute("data-harness-mark"),
					font: parseFloat(
						getComputedStyle(document.querySelector("[data-slot=card-title]")!)
							.fontSize,
					),
					bodyHeight: card
						.querySelector('[data-slot="card-content"]')!
						.getBoundingClientRect().height,
					scroll: document.documentElement.scrollHeight,
					pageScroll:
						document.querySelector('[data-slot="page"]')!.scrollHeight,
					pageHeight:
						document.querySelector('[data-slot="page"]')!.clientHeight,
					height: innerHeight,
					width: innerWidth,
					surface: getComputedStyle(card).backgroundColor,
					accent: getComputedStyle(
						document.querySelector('[data-decision-intent="approve"]')!,
					).backgroundColor,
				};
			});
			// Phones keep Later and Why this in the row's "⋯" menu; "⋯" shows everywhere.
			assert.equal(
				result.actions.length,
				width < 640 ? 3 : 5,
				width < 640
					? "Approve, Not this and ⋯ share the footer"
					: "Approve, Not this, Later, Why this and ⋯ share the footer",
			);
			assert(
				result.bodyHeight >= 44,
				`Proposal body collapsed: ${JSON.stringify(result)}`,
			);
			for (const rect of result.actions)
				assert(
					rect.top >= 0 &&
						rect.bottom <= result.height &&
						rect.left >= 0 &&
						rect.right <= result.width,
					`${width}x${height} ${colorScheme} ${stage}: ${JSON.stringify(result)}`,
				);
			assert(
				result.scroll <= result.height &&
					result.pageScroll <= result.pageHeight,
				`Page scrolled: ${JSON.stringify(result)}`,
			);
			assert(result.title.length <= 90 && result.font <= 36);
			assert(
				result.proposer.startsWith("Codex") &&
					result.proposer.includes("Example Website Publishing Platform") &&
					result.harness === "codex",
			);
			assert.equal(result.accent, "rgb(36, 99, 235)");
			assert.equal(
				result.surface,
				colorScheme === "dark" ? "rgb(30, 26, 47)" : "rgb(236, 236, 243)",
			);
		}
		await check("collapsed");
		await page
			.getByRole("button", { name: "More", exact: true })
			.first()
			.click();
		await check("expanded");
		if (width < 640) {
			await page.getByRole("button", { name: "More actions" }).click();
			await page
				.getByRole("menuitem", { name: "Why am I seeing this" })
				.click();
		} else
			await page
				.getByRole("button", { name: "Why am I seeing this?", exact: true })
				.click();
		await check("why expanded");
		if (process.env.TEDIX_SCREENSHOT_DIR)
			await page.screenshot({
				path: `${process.env.TEDIX_SCREENSHOT_DIR}/deck-${width}x${height}-${colorScheme}.png`,
			});
		console.log(
			`PASS ${width}x${height} ${colorScheme}: collapsed, More, Why, theme accent, no page scroll`,
		);
	}
	// Exercise the full generic app renderer as well as the long-card fixture.
	for (const [width, height, mode] of [
		[1280, 720, "light"],
		[390, 844, "dark"],
	] as const) {
		await page.setViewportSize({ width, height });
		await page.goto(`${origin}/browser-tests/deck.html?long-proposal=1`);
		await openExamples(page);
		await page.keyboard.press("Escape");
		await page.locator("[data-decision-actions]").waitFor();
		await page.evaluate(() => document.fonts.ready);
		await page.evaluate(
			(mode) =>
				document.documentElement.classList.toggle("dark", mode === "dark"),
			mode,
		);
		const layout = await page.evaluate(() => ({
			height: innerHeight,
			scroll: document.documentElement.scrollHeight,
			title: document.querySelector('[data-slot="card-title"]')!.textContent!,
			actions: [
				...document.querySelectorAll("[data-decision-actions] button"),
			].map((el) => {
				const r = el.getBoundingClientRect();
				return { top: r.top, bottom: r.bottom };
			}),
		}));
		assert(layout.actions.length >= 2);
		assert(layout.title.length <= 90);
		assert(
			layout.scroll <= layout.height,
			`Generic renderer page scroll ${width}x${height}: ${JSON.stringify(layout)}`,
		);
		for (const rect of layout.actions)
			assert(
				rect.top >= 0 && rect.bottom <= layout.height,
				`Generic renderer action overflow: ${JSON.stringify(layout)}`,
			);
		console.log(`PASS generic renderer ${width}x${height} ${mode}`);
	}
	// Tall headers and stacked multi-option footers at 375x812 must never clip
	// footer actions or collapse the scrollable body below its minimum height.
	for (const mode of ["light", "dark"] as const) {
		await page.setViewportSize({ width: 375, height: 812 });
		await page.emulateMedia({ colorScheme: mode, reducedMotion: "reduce" });
		await page.goto(`${origin}/browser-tests/deck-viewport.html`);
		await page.locator("[data-decision-actions]").waitFor();
		await page.evaluate((colorScheme) => {
			document.documentElement.classList.toggle("dark", colorScheme === "dark");
			const card = document.querySelector<HTMLElement>(".fd-card")!;
			const title = card.querySelector<HTMLElement>(
				'[data-slot="card-title"]',
			)!;
			title.textContent =
				"Approve production rollout of the multi-region core-copy migration and verify zero-downtime cutover across all active organization workspaces, billing receipts, workspace outputs, and dispatcher lanes before Monday morning?";
			const actions = card.querySelector<HTMLElement>(
				"[data-decision-actions]",
			)!;
			actions.setAttribute("data-multi-option", "true");
			const template = actions.querySelector<HTMLButtonElement>("button")!;
			for (const label of [
				"Run guided verification before enabling traffic",
				"Keep current rollout paused until Monday review",
			]) {
				const option = template.cloneNode(true) as HTMLButtonElement;
				option.textContent = label;
				option.setAttribute("data-decision-option", "true");
				actions.prepend(option);
			}
		}, mode);
		const tallCard = await page.evaluate(() => {
			const card = document.querySelector<HTMLElement>(".fd-card")!;
			const cardRect = card.getBoundingClientRect();
			const contentRect = card
				.querySelector<HTMLElement>('[data-slot="card-content"]')!
				.getBoundingClientRect();
			const footerRect = card
				.querySelector<HTMLElement>('[data-slot="card-footer"]')!
				.getBoundingClientRect();
			const clippedButtons = [
				...card.querySelectorAll<HTMLElement>(
					'[data-slot="card-footer"] button',
				),
			]
				.filter((button) => button.getClientRects().length)
				.map((button) => ({
					label: (button.getAttribute("aria-label") || button.textContent || "")
						.trim()
						.slice(0, 32),
					bottom: button.getBoundingClientRect().bottom,
				}))
				.filter((button) => button.bottom > cardRect.bottom + 1);
			return {
				cardBottom: cardRect.bottom,
				footerBottom: footerRect.bottom,
				bodyHeight: contentRect.height,
				clippedButtons,
			};
		});
		assert(
			tallCard.footerBottom <= tallCard.cardBottom + 1,
			`375x812 ${mode}: footer clipped outside card: ${JSON.stringify(tallCard)}`,
		);
		assert.deepEqual(
			tallCard.clippedButtons,
			[],
			`375x812 ${mode}: footer buttons clipped: ${JSON.stringify(tallCard)}`,
		);
		assert(
			tallCard.bodyHeight >= 44,
			`375x812 ${mode}: body collapsed below 44px: ${JSON.stringify(tallCard)}`,
		);
		console.log(`PASS 375x812 ${mode}: tall header + multi-option footer`);
	}
	// At 375x812 dark, paging Next after the page has scrolled must reveal the
	// next card heading below the sticky toolbar, preserve 44px footer controls,
	// and keep keyboard focus intact.
	await page.setViewportSize({ width: 375, height: 812 });
	await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
	await page.goto(`${origin}/work?view=deck`);
	await page.locator(".fd-deck-current .fd-card").waitFor();
	await page.evaluate(() => {
		document.documentElement.classList.add("dark");
		const pageEl = document.querySelector<HTMLElement>('[data-slot="page"]')!;
		const spacer = document.createElement("div");
		spacer.style.height = "280px";
		spacer.style.flexShrink = "0";
		pageEl.appendChild(spacer);
		pageEl.scrollTop = 246;
	});
	const firstTitle = await page
		.locator('.fd-deck-current [data-slot="card-title"]')
		.innerText();
	const phoneNext = page.locator(
		'.fd-deck-phone-paging button[aria-label="Next"]',
	);
	await phoneNext.focus();
	await page.keyboard.press("Enter");
	await page.waitForFunction(
		(previous) =>
			document
				.querySelector<HTMLElement>('.fd-deck-current [data-slot="card-title"]')
				?.innerText.trim() !== previous.trim(),
		firstTitle,
	);
	const afterNext = await page.evaluate(() => {
		const toolbar = document
			.querySelector<HTMLElement>(".fd-work-toolbar-slot")!
			.getBoundingClientRect();
		const cardEl = document.querySelector<HTMLElement>(
			".fd-deck-current .fd-card",
		)!;
		const card = cardEl.getBoundingClientRect();
		const headerEl = cardEl.querySelector<HTMLElement>(
			'[data-slot="card-header"]',
		)!;
		const header = headerEl.getBoundingClientRect();
		const title = cardEl
			.querySelector<HTMLElement>('[data-slot="card-title"]')!
			.getBoundingClientRect();
		const body = cardEl
			.querySelector<HTMLElement>('[data-slot="card-content"]')!
			.getBoundingClientRect();
		const footer = cardEl
			.querySelector<HTMLElement>('[data-slot="card-footer"]')!
			.getBoundingClientRect();
		const shortButtons = [
			...cardEl.querySelectorAll<HTMLElement>(
				'[data-slot="card-footer"] button',
			),
		]
			.filter((button) => button.getClientRects().length)
			.map((button) => ({
				label: (button.getAttribute("aria-label") || button.textContent || "")
					.trim()
					.slice(0, 24),
				height: Math.round(button.getBoundingClientRect().height),
			}))
			.filter((button) => button.height < 44);
		return {
			toolbarBottom: Math.round(toolbar.bottom),
			cardTop: Math.round(card.top),
			cardBottom: Math.round(card.bottom),
			headerTop: Math.round(header.top),
			headerBottom: Math.round(header.bottom),
			headerClientHeight: headerEl.clientHeight,
			headerScrollHeight: headerEl.scrollHeight,
			titleTop: Math.round(title.top),
			titleBottom: Math.round(title.bottom),
			bodyHeight: Math.round(body.height),
			footerBottom: Math.round(footer.bottom),
			shortButtons,
			activeAria: document.activeElement?.getAttribute("aria-label") ?? null,
		};
	});
	assert(
		afterNext.cardTop >= afterNext.toolbarBottom,
		`375x812 dark Next: card top ${afterNext.cardTop} behind toolbar ${afterNext.toolbarBottom}`,
	);
	assert(
		afterNext.titleTop >= afterNext.toolbarBottom,
		`375x812 dark Next: heading top ${afterNext.titleTop} behind toolbar ${afterNext.toolbarBottom}`,
	);
	assert(
		afterNext.titleBottom <= afterNext.headerBottom + 1,
		`375x812 dark Next: wrapped heading bottom ${afterNext.titleBottom} clipped by header ${afterNext.headerBottom}`,
	);
	assert(
		afterNext.headerScrollHeight <= afterNext.headerClientHeight + 1,
		`375x812 dark Next: inner header overflows (${afterNext.headerScrollHeight} > ${afterNext.headerClientHeight})`,
	);
	assert(
		afterNext.bodyHeight >= 44,
		`375x812 dark Next: body collapsed below 44px (${afterNext.bodyHeight})`,
	);
	assert(
		afterNext.footerBottom <= afterNext.cardBottom + 1,
		`375x812 dark Next: footer ${afterNext.footerBottom} clipped outside card ${afterNext.cardBottom}`,
	);
	assert.deepEqual(
		afterNext.shortButtons,
		[],
		`375x812 dark Next: footer controls below 44px: ${JSON.stringify(afterNext.shortButtons)}`,
	);
	assert.equal(
		afterNext.activeAria,
		"Next",
		"375x812 dark Next: keyboard focus stays on Next button",
	);
	// Even with a long wrapped heading and two proposer metadata links (project +
	// long work title), the complete wrapped heading must fit at rest without
	// scrolling the inner header, while preserving body >= 44px and footer actions.
	const wrappedHeadingCheck = await page.evaluate(() => {
		const cardEl = document.querySelector<HTMLElement>(
			".fd-deck-current .fd-card",
		)!;
		const titleEl = cardEl.querySelector<HTMLElement>(
			'[data-slot="card-title"]',
		)!;
		const metaEl = cardEl.querySelector<HTMLElement>(".fd-proposer-meta");
		const origTitle = titleEl.textContent;
		const origMetaHtml = metaEl?.innerHTML ?? null;
		titleEl.textContent =
			"Can you provide an Azul-authorized executor for the Poppidealo demo?";
		if (metaEl) {
			const link = metaEl.querySelector("a");
			if (link) {
				const extra = link.cloneNode(true) as HTMLAnchorElement;
				const span = extra.querySelector("span") ?? extra;
				span.textContent =
					"Poppidealo: shop agent-readiness workflow and fictional Poppy shop";
				metaEl.appendChild(extra);
			}
		}
		const card = cardEl.getBoundingClientRect();
		const headerEl = cardEl.querySelector<HTMLElement>(
			'[data-slot="card-header"]',
		)!;
		const header = headerEl.getBoundingClientRect();
		const title = titleEl.getBoundingClientRect();
		const body = cardEl
			.querySelector<HTMLElement>('[data-slot="card-content"]')!
			.getBoundingClientRect();
		const footer = cardEl
			.querySelector<HTMLElement>('[data-slot="card-footer"]')!
			.getBoundingClientRect();
		const result = {
			headerClientHeight: headerEl.clientHeight,
			headerScrollHeight: headerEl.scrollHeight,
			headerBottom: Math.round(header.bottom),
			titleTop: Math.round(title.top),
			titleBottom: Math.round(title.bottom),
			bodyHeight: Math.round(body.height),
			footerBottom: Math.round(footer.bottom),
			cardBottom: Math.round(card.bottom),
		};
		titleEl.textContent = origTitle;
		if (metaEl && origMetaHtml !== null) metaEl.innerHTML = origMetaHtml;
		return result;
	});
	assert(
		wrappedHeadingCheck.titleBottom <= wrappedHeadingCheck.headerBottom + 1,
		`375x812 dark wrapped heading clipped: ${JSON.stringify(wrappedHeadingCheck)}`,
	);
	assert(
		wrappedHeadingCheck.headerScrollHeight <=
			wrappedHeadingCheck.headerClientHeight + 1,
		`375x812 dark wrapped heading requires inner scroll: ${JSON.stringify(wrappedHeadingCheck)}`,
	);
	assert(
		wrappedHeadingCheck.bodyHeight >= 44,
		`375x812 dark wrapped heading collapsed body: ${JSON.stringify(wrappedHeadingCheck)}`,
	);
	assert(
		wrappedHeadingCheck.footerBottom <= wrappedHeadingCheck.cardBottom + 1,
		`375x812 dark wrapped heading clipped footer: ${JSON.stringify(wrappedHeadingCheck)}`,
	);
	await page.locator(".fd-deck-current .fd-decision").focus();
	await page.evaluate(() => {
		const pageEl = document.querySelector<HTMLElement>('[data-slot="page"]')!;
		pageEl.scrollTop = 246;
	});
	await page.keyboard.press("ArrowLeft");
	await page.waitForFunction(
		(expected) =>
			document
				.querySelector<HTMLElement>('.fd-deck-current [data-slot="card-title"]')
				?.innerText.trim() === expected.trim(),
		firstTitle,
	);
	const afterArrow = await page.evaluate(() => {
		const toolbar = document
			.querySelector<HTMLElement>(".fd-work-toolbar-slot")!
			.getBoundingClientRect();
		const card = document
			.querySelector<HTMLElement>(".fd-deck-current .fd-card")!
			.getBoundingClientRect();
		return {
			toolbarBottom: Math.round(toolbar.bottom),
			cardTop: Math.round(card.top),
			activeTag: document.activeElement?.tagName ?? null,
		};
	});
	assert(
		afterArrow.cardTop >= afterArrow.toolbarBottom,
		`375x812 dark ArrowLeft: card top ${afterArrow.cardTop} behind toolbar ${afterArrow.toolbarBottom}`,
	);
	assert.equal(
		afterArrow.activeTag,
		"SECTION",
		"375x812 dark ArrowLeft: keyboard focus moves to revealed card",
	);
	console.log("PASS 375x812 dark: Next reveals heading and preserves focus");
} finally {
	await browser?.close();
	await server.stop();
}
