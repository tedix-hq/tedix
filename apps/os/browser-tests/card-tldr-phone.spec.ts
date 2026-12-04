import assert from "node:assert/strict";
import { chromium, type Browser } from "playwright";
import { startFixtureServer } from "./fixture-server";

// Journey: a person on a phone reads a plain-language decision card, first in Tedix OS and then as the MCP app card; the technical source stays hidden until they open Details, then shows in full, and neither card overflows the screen.
const server = await startFixtureServer("/browser-tests/card-tldr.html");
let browser: Browser | undefined;
try {
	browser = await chromium.launch({ headless: true });
	const page = await browser.newPage({
		viewport: { width: 390, height: 844 },
	});
	for (const mcp of [false, true]) {
		const surface = mcp ? "MCP app card" : "OS card";
		await page.goto(
			`${server.origin}/browser-tests/card-tldr.html${mcp ? "?mcp=1" : ""}`,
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
			`${surface}: technical source stays behind Details`,
		);
		assert(
			await page.evaluate(
				() => document.documentElement.scrollWidth <= innerWidth,
			),
			`${surface}: plain card has no horizontal overflow`,
		);
		if (mcp) {
			// The MCP card's Details is a native disclosure; open it from the keyboard.
			await plain.locator("summary").focus();
			await page.keyboard.press("Enter");
		} else
			await page
				.getByRole("button", { name: "Details for agents", exact: true })
				.click();
		assert(
			await page
				.getByText("Source invocation:", { exact: false })
				.filter({ visible: true })
				.first()
				.isVisible(),
			`${surface}: the exact source remains available`,
		);
	}
	console.log("Plain decision cards on a phone passed");
} finally {
	await browser?.close();
	await server.stop();
}
