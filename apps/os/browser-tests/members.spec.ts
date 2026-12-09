import { chromium, type Browser } from "playwright";
import { mkdir } from "node:fs/promises";
import { startFixtureServer } from "./fixture-server";

// Journey: Luz, a non-admin member, opens Work's Decisions and sees the
// configured decision Deck with her own and shared factory cards, never the
// owner's private one; "Not now" snoozes a card for her alone, and the
// Latest updates feed's Apps filter shows the same sources. A shared card
// link opens that exact card, and a link to a private card says it is
// unavailable.
// Two passes: a 375px phone in Spanish (longer labels, phone card layout) and
// a 1280px desktop in English; theme does not change this journey.

const server = await startFixtureServer("/browser-tests/members.html");
const { origin } = server;
const evidenceDir = process.env.MEMBER_EVIDENCE_DIR;
let browser: Browser | undefined;
try {
	if (evidenceDir) await mkdir(evidenceDir, { recursive: true });
	browser = await chromium.launch({ headless: true });
	for (const [locale, width, height] of [
		["es", 375, 844],
		["en", 1280, 794],
	] as const) {
		const page = await browser.newPage({
			viewport: { width, height },
		});
		const requests: string[] = [];
		const resizeErrors: string[] = [];
		page.on("pageerror", (error) => {
			if (error.message.includes("ResizeObserver"))
				resizeErrors.push(error.message);
		});
		page.on("request", (request) => {
			if (request.url().includes("/api/")) requests.push(request.url());
		});
		await page.goto(`${origin}/browser-tests/members.html?locale=${locale}`);
		await page.locator(".fd-decision").waitFor();
		const text = await page.locator("body").innerText();
		if (
			!(await page
				.getByRole("button", {
					name: "Decision context",
					exact: true,
				})
				.isVisible())
		)
			throw new Error(
				"Work did not land on the configured Deck in the member's locale",
			);
		if (!text.includes("Review Luz's inbox follow-up?"))
			throw new Error("Member's own factory card is missing");
		if (text.includes("PRIVATE_OWNER_SENTINEL"))
			throw new Error("Another person's private card leaked");
		if (
			await page.evaluate(
				() => document.documentElement.scrollWidth > innerWidth,
			)
		)
			throw new Error(`Member Deck overflow at ${width}/${locale}`);
		await page.locator("[data-decision-actions]").waitFor();
		await page.evaluate(() =>
			Promise.all(
				document
					.getAnimations()
					.map((animation) => animation.finished.catch(() => {})),
			),
		);
		const layout = await page.locator(".fd-card").evaluate((card) => {
			const bounds = card.getBoundingClientRect();
			const actions = card
				.querySelector("[data-decision-actions]")!
				.getBoundingClientRect();
			const body = card
				.querySelector('[data-slot="card-content"]')!
				.getBoundingClientRect();
			return {
				bottom: bounds.bottom,
				actionsBottom: actions.bottom,
				bodyHeight: body.height,
				viewportHeight: innerHeight,
			};
		});
		if (
			layout.bodyHeight < 44 ||
			layout.actionsBottom > Math.min(layout.bottom, layout.viewportHeight) + 1
		)
			throw new Error(
				`Member factory card is clipped: ${JSON.stringify(layout)}`,
			);
		if (evidenceDir)
			await page.screenshot({
				path: `${evidenceDir}/member-deck-${locale}-${width}.png`,
				fullPage: true,
			});
		const later = locale === "es" ? "Ahora no" : "Not now";
		// Not now stays in the outcome row at every width.
		await page.getByRole("button", { name: later, exact: true }).click();
		await page.waitForFunction(
			() =>
				!document
					.querySelector(".fd-decision")
					?.textContent?.includes("Review Luz's inbox follow-up?"),
		);
		const keys = await page.evaluate(() => Object.keys(localStorage));
		if (
			!keys.some((key) => key.endsWith(":fictional-luz")) ||
			keys.includes("tedix.cardReview.snoozes")
		)
			throw new Error("Factory snooze is not scoped to this person");
		await page.goto(
			`${origin}/browser-tests/members.html?view=feed&locale=${locale}`,
		);
		// Factory stories are app activity; the Apps chip shows their full
		// timeline. Since bbf04f888c Work's feed shows its chips directly.
		await page.getByRole("button", { name: "Apps", exact: true }).click();
		await page.locator("article").first().waitFor();
		const feed = await page.locator("body").innerText();
		for (const title of [
			"Prepare a short reply",
			"A useful introduction",
			"Review the opportunity together",
		])
			if (!feed.includes(title))
				throw new Error(`Own/shared factory story missing: ${title}`);
		if (
			feed.includes("PRIVATE_OWNER_SENTINEL") ||
			requests.some((url) =>
				url.includes("11111111-1111-4111-8111-000000000006"),
			)
		)
			throw new Error("Private factory content was requested or rendered");
		if (evidenceDir)
			await page.screenshot({
				path: `${evidenceDir}/member-feed-${locale}-${width}.png`,
				fullPage: true,
			});
		if (resizeErrors.length)
			throw new Error(`Deck resize loop: ${resizeErrors.join("; ")}`);
		await page.close();
	}
	// Card links: a shared card opens exactly; a private one stays hidden.
	const linked = await browser.newPage();
	const card = (suffix: string) =>
		`factory:11111111-1111-4111-8111-${suffix}:0`;
	await linked.goto(
		`${origin}/browser-tests/members.html?locale=en#card=${encodeURIComponent(card("000000000011"))}`,
	);
	await linked.locator(".fd-decision").waitFor();
	const linkedText = await linked.locator(".fd-decision").innerText();
	if (
		!linkedText.includes("Luz · Social introduction") ||
		linkedText.includes("Luz · Inbox follow-up")
	)
		throw new Error("Factory link did not select its exact non-default card");
	await linked.goto(
		`${origin}/browser-tests/members.html?locale=en#card=${encodeURIComponent(card("000000000013"))}`,
	);
	await linked
		.getByText("That decision is no longer available in this view.", {
			exact: true,
		})
		.waitFor();
	if (
		(await linked.locator("body").innerText()).includes(
			"PRIVATE_OWNER_SENTINEL",
		)
	)
		throw new Error("Linked private factory card was exposed");
	await linked.close();
	console.log(
		"PASS: fictional non-admin Work landing, own/shared sources, private-source exclusion, per-person snooze and card links; Spanish phone and English desktop",
	);
} finally {
	await browser?.close();
	await server.stop();
}
