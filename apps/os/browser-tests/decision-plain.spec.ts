import assert from "node:assert/strict";
import { chromium, type Browser } from "playwright";
import { startFixtureServer } from "./fixture-server";

// Journey: a person on a phone answers a Codex question whose source is full of IDs and raw links; the card reads as plain English with a relative due date, fits the screen, and after a stale refusal one more Send answer saves against the newer note it showed.
// The other retry path (the notice's own button), the hidden identifiers and the due date wording are unit-tested in src/components/work-decision-card.test.tsx.
const server = await startFixtureServer("/browser-tests/decision-plain.html");
let browser: Browser | undefined;
try {
	browser = await chromium.launch({ headless: true });
	const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
	await page.goto(`${server.origin}/browser-tests/decision-plain.html?stale`);
	const card = page.getByRole("region", {
		name: "Give the research team read access to the pilot share?",
	});
	await card.waitFor();
	const visible = await card.innerText();
	assert.doesNotMatch(
		visible,
		/cbf08453|57e61f8a|894b5978|E151103|\.local|external_agent|shares\.update|% sure|Tedix recommends/,
		"no raw identifiers or jargon on the card",
	);
	assert.match(visible, /3 days overdue/, "relative due date");
	await card.getByText("What each choice does", { exact: true }).click();
	assert.match(
		await card.innerText(),
		/Give access:?\s*Codex opens the research folder/,
		"the primary option says what happens",
	);
	await card.getByRole("button", { name: "Context", exact: true }).click();
	await card
		.getByRole("link", { name: "Open Work record", exact: true })
		.waitFor();
	await card.getByLabel("Your answer").fill("Only the research folder.");
	await card.getByRole("button", { name: "Send answer", exact: true }).click();
	await card.getByText("Something changed since this was asked").waitFor();
	assert.doesNotMatch(
		await card.locator(".fd-stale").innerText(),
		/47464594|https?:/,
		"the newer note is shown without IDs or raw links",
	);
	// Measured before saving: a saved card flies off the edge on purpose.
	assert(
		await page.evaluate(
			() => document.documentElement.scrollWidth <= innerWidth,
		),
		"no horizontal overflow",
	);
	// One more click saves it, against the version the notice showed.
	await card.getByRole("button", { name: "Send answer", exact: true }).click();
	await page.waitForFunction(
		() => document.documentElement.dataset.saved === "2",
	);
	assert.deepEqual(
		await page.evaluate(
			() => (window as unknown as { saved: unknown[] }).saved,
		),
		[
			{
				attempts: 2,
				action: "answer",
				signal: "answer",
				body: "Only the research folder.",
				reviewedChangesThrough: "2026-11-04T09:20:00.000Z",
			},
		],
	);
	console.log("Plain decision card on a phone passed");
} finally {
	await browser?.close();
	await server.stop();
}
