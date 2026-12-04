import { startFixtureServer } from "./fixture-server";
import assert from "node:assert/strict";
import { chromium, type Browser } from "playwright";

// Journey: an admin opens Team › Members with very long member identities. On
// a 390px phone the rows ellipsize and keep every control on screen; a 700px
// desktop content lane still shows the list; at 1280px the table fits all
// columns. The list/table switch is a 42rem container query, so the 700px lane
// proves it follows the content width, not the viewport. One theme: nothing
// here depends on colour.

const fixturePath = "/browser-tests/team-members.html";
const server = await startFixtureServer(fixturePath);
const fixture = `${server.origin}${fixturePath}`;

let browser: Browser | undefined;
try {
	browser = await chromium.launch({ headless: true });
	{
		// Phone: long identities ellipsize and every row keeps its controls.
		const page = await browser.newPage({
			viewport: { width: 390, height: 844 },
			isMobile: true,
			hasTouch: true,
		});
		await page.goto(fixture);
		const list = page.locator('ul[aria-label="Organization members"]');
		await list.locator("li").first().waitFor();
		const rows = list.locator("li");
		assert.equal(await rows.count(), 6, "all fixture rows render");

		const overflow = await page.evaluate(() => ({
			document: document.documentElement.scrollWidth - innerWidth,
			body: document.body.scrollWidth - innerWidth,
		}));
		assert(
			overflow.document <= 0 && overflow.body <= 0,
			`no horizontal overflow at 390px ${JSON.stringify(overflow)}`,
		);

		const geometry = await page.evaluate(() => {
			const inside = (rect: DOMRect, left: number, right: number) =>
				rect.left >= left - 0.5 && rect.right <= right + 0.5;
			return [
				...document.querySelectorAll<HTMLElement>(
					'ul[aria-label="Organization members"] > li',
				),
			].map((row) => {
				const rowRect = row.getBoundingClientRect();
				// The badge wrapper uses display: contents. Measure the rendered pill.
				const cells = [
					...row.querySelectorAll<HTMLElement>(
						'[data-slot="text"], [data-slot="badge"] > *, button, [role="combobox"]',
					),
				];
				return {
					rowOverflow: row.scrollWidth - row.clientWidth,
					rowInViewport: inside(rowRect, 0, innerWidth),
					cellsInRow: cells.every((cell) =>
						inside(cell.getBoundingClientRect(), rowRect.left, rowRect.right),
					),
					textEllipsizes: cells
						.filter((cell) => cell.dataset.slot === "text")
						.every(
							(cell) => getComputedStyle(cell).textOverflow === "ellipsis",
						),
					clipped: cells
						.filter((cell) => cell.dataset.slot === "text")
						.some((cell) => cell.scrollWidth > cell.clientWidth),
				};
			});
		});
		geometry.forEach((row, index) => {
			const label = `row ${index}`;
			assert(row.rowInViewport, `${label}: row stays inside the viewport`);
			assert(
				row.rowOverflow <= 0,
				`${label}: row content does not overflow ${JSON.stringify(row)}`,
			);
			assert(row.cellsInRow, `${label}: cells stay inside the row`);
			assert(row.textEllipsizes, `${label}: identity text can ellipsize`);
			// Rows 0-4 carry the fixture's long identities; the plain owner row
			// fits untruncated.
			if (index < 5)
				assert(row.clipped, `${label}: long identity ellipsizes in place`);
		});

		// Every row still offers its controls at phone width: the actions menu
		// on all six rows and the role select on the manageable ones (the self
		// and owner rows show a badge instead).
		const actions = list.getByRole("button", { name: /^Actions for / });
		assert.equal(await actions.count(), 6, "every row keeps actions");
		const roleControls = list.locator('[aria-label^="Role for "]');
		assert.equal(
			await roleControls.count(),
			4,
			"manageable rows keep the role control",
		);
		await page.close();
	}
	// Desktop: a narrow 700px content lane keeps the list; 1280px shows the table.
	const desktop = await browser.newPage({
		viewport: { width: 960, height: 850 },
	});
	await desktop.goto(fixture);
	// At 960px the expanded OS sidebar leaves a 700px content lane.
	await desktop.addStyleTag({
		content: "@media (max-width: 1000px) { #root { max-width: 700px; } }",
	});
	const list = desktop.getByRole("list", { name: "Organization members" });
	await list.waitFor();
	assert.equal(
		await list.getByRole("button", { name: /^Actions for / }).count(),
		6,
	);

	await desktop.setViewportSize({ width: 1280, height: 850 });
	const table = desktop.getByRole("table", { name: "Team members" });
	await table.waitFor();
	assert.equal(await list.isVisible(), false);
	assert(
		await table.evaluate((element) => {
			const container = element.parentElement!;
			return container.scrollWidth <= container.clientWidth + 1;
		}),
		"long member identities leave room for all columns in the wide table",
	);
	await desktop.close();
	console.log(
		"PASS: members rows keep long identities and controls inside a 390px phone, a 700px lane and the 1280px table",
	);
} finally {
	await browser?.close();
	await server.stop();
}
