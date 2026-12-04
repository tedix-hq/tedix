import assert from "node:assert/strict";
import { chromium } from "playwright";
import { startFixtureServer } from "./fixture-server";

// Journey: on a tablet below the 820px line, a person switches an open app
// between App, Code, History and Connections from the view tabs, then opens it
// straight on Review; each tab's label fits, tabs and top-bar actions are 44px
// targets, keyboard focus shows a ring, and the selected tab stays in sight.
// The phone's View menu is covered by workspace-nav.spec.ts and
// workspace-phone-item-row.spec.ts.
const workpiecePath =
	"/workspace/00000030-0000-4000-8000-000000000001?workpiece=gadget%3A00000031-0000-4000-8000-00000000000a&pane=workpiece";
const views = ["App", "Code", "History", "Connections"];
const server = await startFixtureServer("/work");

try {
	const browser = await chromium.launch({ headless: true });
	try {
		const width = 768;
		const label = `${chromium.name()}/${width}`;
		const page = await browser.newPage({
			viewport: { width, height: 844 },
		});
		await page.goto(`${server.origin}${workpiecePath}`);
		const switcher = page.getByRole("group", {
			name: "Active workpiece view",
		});
		await switcher.waitFor();
		const segments = await switcher.locator("button").evaluateAll((els) =>
			els.map((el) => {
				const box = el.getBoundingClientRect();
				return {
					text: el.textContent ?? "",
					left: box.left,
					right: box.right,
					width: box.width,
					height: box.height,
					clipped: el.scrollWidth > el.clientWidth,
				};
			}),
		);
		assert.deepEqual(
			segments.map((segment) => segment.text),
			views,
			`${label}: exactly these views are offered`,
		);
		for (const [index, segment] of segments.entries()) {
			assert(!segment.clipped, `${label}: ${segment.text} label fits`);
			const next = segments[index + 1];
			if (next)
				assert(
					segment.right <= next.left + 0.5,
					`${label}: ${segment.text} does not overlap ${next.text}`,
				);
			assert(
				segment.width >= 44 && segment.height >= 44,
				`${label}: ${segment.text} keeps a 44px hit target`,
			);
		}
		const headerActions = await page
			.locator(".canvas-workspace-header button")
			.evaluateAll((els) =>
				els
					.filter((el) => el.getBoundingClientRect().width > 0)
					.map((el) => {
						const box = el.getBoundingClientRect();
						return {
							name:
								el.getAttribute("aria-label") ??
								el.getAttribute("title") ??
								el.textContent ??
								"",
							width: box.width,
							height: box.height,
						};
					}),
			);
		assert(
			headerActions.length > 0,
			`${label}: the workspace header shows its actions`,
		);
		for (const action of headerActions) {
			assert(
				action.width >= 44 && action.height >= 44,
				`${label}: header action "${action.name}" is at least 44x44`,
			);
		}
		// A focused view segment keeps its ring inside the scrolling row.
		{
			const focus = await switcher
				.getByRole("button", { name: "History", exact: true })
				.evaluate((el) => {
					el.focus({ focusVisible: true });
					const style = getComputedStyle(el);
					return {
						visible: el.matches(":focus-visible"),
						outlineStyle: style.outlineStyle,
						outlineWidth: style.outlineWidth,
					};
				});
			assert.equal(
				focus.visible,
				true,
				`${label}: a view segment takes keyboard focus`,
			);
			assert.equal(
				focus.outlineStyle,
				"solid",
				`${label}: the focus ring is drawn`,
			);
			assert.equal(
				focus.outlineWidth,
				"2px",
				`${label}: the focus ring is 2px`,
			);
		}
		assert(
			await page.evaluate(
				() => document.documentElement.scrollWidth <= innerWidth,
			),
			`${label}: no sideways page scroll`,
		);
		for (const view of views.toReversed()) {
			const segment = switcher.getByRole("button", {
				name: view,
				exact: true,
			});
			await segment.click();
			assert.equal(
				await segment.getAttribute("aria-pressed"),
				"true",
				`${label}: ${view} is reachable`,
			);
		}
		// Open straight on Review, which joins the row as its last segment:
		// the row must reveal it unaided.
		await page.goto(`${server.origin}${workpiecePath}&view=activity`);
		await page.waitForFunction(() => {
			const el = document.querySelector('[aria-label="Active workpiece view"]');
			if (!el) return false;
			const view = el.getBoundingClientRect();
			const active = el
				.querySelector('[aria-pressed="true"]')
				?.getBoundingClientRect();
			return (
				active &&
				active.left >= view.left - 0.5 &&
				active.right <= view.right + 0.5 &&
				active.right <= innerWidth + 0.5
			);
		});
		assert.equal(
			await switcher
				.getByRole("button", { name: "Review", exact: true })
				.getAttribute("aria-pressed"),
			"true",
		);
		await page.close();
	} finally {
		await browser.close();
	}
} finally {
	await server.stop();
}
