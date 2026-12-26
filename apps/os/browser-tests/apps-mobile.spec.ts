import assert from "node:assert/strict";
import { chromium, type Locator, type Page } from "playwright";
import { startFixtureServer } from "./fixture-server";

const provider = "EnterpriseDocumentManagementProvider".repeat(2);

async function assertFits(elements: Locator, allowEllipsis = false) {
	await elements.first().waitFor();
	const failures = await elements.evaluateAll((nodes, allowEllipsis) => {
		function measure(node: Element) {
			const tolerance = 1;
			const box = node.getBoundingClientRect();
			// Playwright counts one-pixel, screen-reader-only labels as visible.
			if (node.closest(".sr-only") || (box.width <= 1 && box.height <= 1))
				return null;
			const style = getComputedStyle(node);
			const ellipsis =
				allowEllipsis &&
				style.textOverflow === "ellipsis" &&
				style.overflowX !== "visible" &&
				style.whiteSpace === "nowrap";
			// Measure text lines without counting decorative children such as tooltip arrows.
			const rects = [];
			const textNodes = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
			const range = document.createRange();
			while (textNodes.nextNode()) {
				const text = textNodes.currentNode;
				if (!text.textContent?.trim()) continue;
				range.selectNodeContents(text);
				rects.push(...range.getClientRects());
			}
			if (!box.width || rects.length === 0) return "no rendered content";
			let left = 0;
			let right = innerWidth;
			for (
				let ancestor: Element | null = node;
				ancestor;
				ancestor = ancestor.parentElement
			) {
				if (
					ancestor !== node &&
					getComputedStyle(ancestor).overflowX === "visible"
				)
					continue;
				if (ancestor.clientWidth === 0) continue;
				const start =
					ancestor.getBoundingClientRect().left + ancestor.clientLeft;
				left = Math.max(left, start);
				right = Math.min(right, start + ancestor.clientWidth);
			}
			// The pill or text box must fit even when the name inside uses an ellipsis.
			if (box.left < left - tolerance || box.right > right + tolerance)
				return `box [${box.left}, ${box.right}] crosses [${left}, ${right}]`;
			for (const rect of rects) {
				if (
					!ellipsis &&
					(rect.left < left - tolerance || rect.right > right + tolerance)
				)
					return `text [${rect.left}, ${rect.right}] crosses [${left}, ${right}]`;
				if (
					rect.top < box.top - tolerance ||
					rect.bottom > box.bottom + tolerance
				)
					return "text crosses the top or bottom of its box";
			}
			return null;
		}
		return nodes.flatMap((node) => {
			const failure = measure(node);
			return failure ? [`${node.textContent}: ${failure}`] : [];
		});
	}, allowEllipsis);
	assert.deepEqual(failures, [], elements.page().url());
}

async function assertNamesFit(page: Page, expected: string[]) {
	for (const text of expected)
		await page
			.getByText(text, { exact: true })
			.filter({ visible: true })
			.first()
			.waitFor();
	await page.evaluate(() => document.fonts.ready);
	await assertFits(page.getByText(provider).filter({ visible: true }), true);
	const scrollers = await page
		.locator("main, [data-slot=page], [data-slot=dialog-body]:visible")
		.evaluateAll((nodes) =>
			[document.documentElement, ...nodes]
				.filter((node) => node.scrollWidth > node.clientWidth)
				.map((node) => [node.tagName, node.clientWidth, node.scrollWidth]),
		);
	assert.deepEqual(scrollers, [], `${page.url()}: horizontal overflow`);
}

async function assertBadgesFit(container: Locator) {
	await assertFits(container.locator('[data-slot="badge"] > :visible'));
}

const server = await startFixtureServer("/explore/apps");
const browser = await chromium.launch();
try {
	const page = await browser.newPage({
		viewport: { width: 375, height: 812 },
		reducedMotion: "reduce",
	});
	await page.route(
		"**/api/rpc/{catalog/list,catalog/getBySlug,apps/list,apps/getByIdWithTools,connections/getUserConnections}",
		async (route) => {
			const response = await route.fetch();
			const body = await response.json();
			const path = new URL(route.request().url()).pathname;
			if (path.endsWith("/getUserConnections")) {
				body.json.data[0].providerName = provider;
				body.json.unchecked = [
					{
						appId: body.json.data[0].appId,
						providerName: provider,
						tokenScope: body.json.data[0].tokenScope,
					},
				];
			} else if (
				path.endsWith("/catalog/list") ||
				path.endsWith("/getBySlug")
			) {
				const app = body.json.apps?.[0] ?? body.json;
				app.name = provider;
				app.developer = provider;
				app.healthStatus = "healthy";
			} else {
				const app = body.json.data?.[0] ?? body.json.app;
				app.name = provider;
			}
			await route.fulfill({ response, json: body });
		},
	);

	await page.goto(server.origin + "/explore/apps");
	const card = page.locator('[data-slot="card"]').filter({ hasText: provider });
	await assertNamesFit(page, [provider, `by ${provider}`]);
	await assertBadgesFit(card);
	await card.first().locator("..").click();
	await page
		.getByRole("heading", { level: 1, name: provider, exact: true })
		.waitFor();
	await assertNamesFit(page, [provider, `by ${provider}`]);
	await assertBadgesFit(page.locator('[data-layout="detail"]'));

	await page.goto(server.origin + "/apps");
	const row = page.locator("[data-app-row]").filter({ hasText: provider });
	await page.getByRole("button", { name: "Check accounts" }).click();
	const accounts = page.getByRole("list", { name: "Connected accounts" });
	const account = accounts.getByRole("listitem").filter({ hasText: provider });
	await account.waitFor();
	await assertNamesFit(page, [
		`${provider} needs setup`,
		`Could not check ${provider}. It may still be connected. Reload to try again.`,
	]);
	await assertBadgesFit(row);
	await assertBadgesFit(account);
	await assertFits(
		page.locator('[data-slot="banner"]').getByRole("link", { name: "Connect" }),
	);

	await row.getByLabel(`Actions for ${provider}`).click();
	await page.getByRole("menuitem", { name: "Technical details" }).click();
	await assertNamesFit(page, [`Technical details · ${provider}`]);
	await page.keyboard.press("Escape");

	await account.getByRole("button", { name: "Disconnect" }).click();
	await assertNamesFit(page, [`Disconnect ${provider}?`]);
	await page
		.getByRole("alertdialog")
		.getByRole("button", { name: "Cancel" })
		.click();

	await row
		.getByRole("link", { name: `${provider}, Needs setup`, exact: true })
		.click();
	await page
		.getByRole("heading", { level: 1, name: provider, exact: true })
		.waitFor();
	await assertNamesFit(page, [provider]);
	console.log("Provider names, badges and scroll areas fit at 375×812");
} finally {
	await browser.close();
	await server.stop();
}
