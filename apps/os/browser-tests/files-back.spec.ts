import assert from "node:assert/strict";
import type { OsOutputLibraryItem } from "@tedix/api-contract/schemas/os-workspaces";
import { chromium } from "playwright";
import { startFixtureServer } from "./fixture-server";

const title = "Untitled Back test";
const server = await startFixtureServer("/outputs", { shared: false });
try {
	const browser = await chromium.launch();
	try {
		const seed = await browser.newContext();
		try {
			for (let index = 0; index < 24; index++) {
				const response = await seed.request.post(
					`${server.origin}/api/rpc/osWorkspaces/outputs/create`,
					{
						data: {
							json: {
								kind: "sheet",
								title,
								content: { kind: "sheet", columns: ["Value"], rows: [[index]] },
							},
						},
					},
				);
				assert(response.ok(), await response.text());
			}
		} finally {
			await seed.close();
		}
		for (const width of [320, 1280]) {
			for (const layout of ["List view", "Grid view"]) {
				const page = await browser.newPage({
					viewport: { width, height: 740 },
					isMobile: width === 320,
					hasTouch: width === 320,
				});
				try {
					// The local library fixture does not implement server-side search.
					await page.route(
						"**/api/rpc/osWorkspaces/outputs/library",
						async (route) => {
							const search = route.request().postDataJSON()?.json?.search;
							if (!search) return route.continue();
							const response = await route.fetch();
							const body = await response.json();
							body.json.items = body.json.items.filter(
								(item: OsOutputLibraryItem) => item.output.title === title,
							);
							body.json.truncated = false;
							await route.fulfill({ response, json: body });
						},
					);
					await page.goto(`${server.origin}/outputs`);
					await page.getByRole("button", { name: layout }).click();
					const search = page.getByRole("searchbox", { name: "Search files" });
					const files = page.getByRole("link", {
						name: `Open ${title}`,
						exact: true,
					});
					await search.fill(title);
					await files.nth(23).waitFor();
					const target = files.nth(17);
					const targetKey = await target.getAttribute("data-file-open");
					const nextKey = await files.nth(18).getAttribute("data-file-open");
					for (let index = 0; index < 18; index++)
						await page.keyboard.press("ArrowDown");
					await target.and(page.locator(":focus-visible")).waitFor();
					const position = () =>
						target.evaluate((element) => {
							const scroller = element.closest(".outputs-library")!;
							const link = element.getBoundingClientRect();
							const viewport = scroller.getBoundingClientRect();
							return {
								scroll: scroller.scrollTop,
								offset: link.top - viewport.top,
								visible:
									link.top >= viewport.top && link.bottom <= viewport.bottom,
							};
						});
					const before = await position();
					assert(
						before.scroll > 0,
						"the eighteenth result should require scrolling",
					);
					await page.keyboard.press("Enter");
					await page.waitForURL("**/outputs/*");
					await page.goBack();
					await target.and(page.locator(":focus-visible")).waitFor();
					assert.equal(await search.inputValue(), title);
					assert.equal(await target.getAttribute("data-file-open"), targetKey);
					assert.equal(await page.locator("[data-file-open]").count(), 24);
					const after = await position();
					assert(
						Math.abs(after.offset - before.offset) <= 1,
						`restored link offset ${after.offset}px, previously ${before.offset}px`,
					);
					assert(
						after.visible,
						"the restored focus ring should be in the scroll viewport",
					);
					await page.keyboard.press("ArrowDown");
					assert.equal(
						await page.locator(":focus").getAttribute("data-file-open"),
						nextKey,
					);

					await page.goForward();
					await page.waitForURL("**/outputs/*");
					// Follow the Files navigation again, rather than returning to the history entry.
					await page
						.locator("a[href='/outputs']")
						.first()
						.evaluate((link) => {
							(link as HTMLAnchorElement).click();
						});
					await search.waitFor();
					assert.equal(await search.inputValue(), "");
					if (width === 1280 && layout === "List view") {
						const actions = page
							.getByRole("button", { name: `More actions for ${title}` })
							.first();
						await actions.press("Enter");
						const item = page.getByRole("menuitem", {
							name: "Rename",
							exact: true,
						});
						await item.waitFor();
						const focusedItem = item.and(page.locator(":focus"));
						const menuSize = await page.getByRole("menuitem").count();
						for (
							let index = 0;
							index < menuSize && !(await focusedItem.count());
							index++
						) {
							await page.keyboard.press("ArrowDown");
						}
						assert.equal(await focusedItem.count(), 1);
						await page.keyboard.press("Enter");
						const rename = page.getByRole("dialog", { name: "Rename file" });
						await rename
							.getByRole("textbox", { name: "File title" })
							.and(page.locator(":focus"))
							.waitFor();
						await page.keyboard.press("Escape");
						await rename.waitFor({ state: "hidden" });
						await actions.and(page.locator(":focus-visible")).waitFor();

						// Opening a page from a menu must not leave focus on the body.
						await page
							.getByRole("button", { name: /account/i })
							.first()
							.press("Enter");
						await page
							.getByRole("menuitem", { name: "Personal settings" })
							.press("Enter");
						await page.waitForURL("**/account/settings**");
						const main = page.locator("main#os-main-content:focus");
						await main.waitFor();
						await page.goBack();
						await page.waitForURL("**/outputs");
						await main.waitFor();
					}
					console.log(
						`Files Back: ${width}px, ${layout}; query, scroll, focus, next result, and fresh entry passed`,
					);
					if (width === 1280 && layout === "List view") {
						await page.goto(`${server.origin}/outputs`);
						const link = page.locator("a[data-file-open][href^='/workspace/']");
						await link.first().press("Enter");
						await page.locator("main#os-main-content:focus").waitFor();
						await page.goBack();
						await link.first().and(page.locator(":focus")).waitFor();
					}
				} finally {
					await page.close();
				}
			}
		}
	} finally {
		await browser.close();
	}
} finally {
	await server.stop();
}
