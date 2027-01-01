import assert from "node:assert/strict";
import { chromium } from "playwright";
import { startFixtureServer } from "./fixture-server";

const server = await startFixtureServer("/", { shared: false });
try {
	const browser = await chromium.launch();
	try {
		for (const width of [1440, 375]) {
			const page = await browser.newPage({
				viewport: { width, height: 850 },
				isMobile: width === 375,
				hasTouch: width === 375,
			});
			try {
				const rpc = async (method: string, json: unknown) => {
					const response = await page.request.post(
						`${server.origin}/api/rpc/osWorkspaces/${method}`,
						{ data: { json } },
					);
					assert(response.ok(), `${method}: ${await response.text()}`);
					return (await response.json()).json;
				};
				const { workspace } = await rpc("workspaces/create", {
					name: `Fictional Records ${width}`,
					visibility: "org",
				});
				const target = "Projects/Archive/Agreements";
				const destination = "Filed";
				const groups = [
					{ path: target, count: 40 },
					{ path: "Projects/Archive/Invoices", count: 20 },
					{ path: destination, count: 1 },
					...Array.from({ length: 9 }, (_, i) => ({
						path: `Records ${i + 1}/2026`,
						count: 48,
					})),
					{ path: null, count: 7 },
				];
				const files = new Map<string, string>();
				for (const { path, count } of groups) {
					const outputIds = [];
					for (let index = 1; index <= count; index++) {
						const title = `${path?.split("/").at(-1) ?? "Loose file"} ${String(index).padStart(2, "0")}${path?.startsWith("Records") ? ` (${path.split("/")[0]})` : ""}`;
						const { output } = await rpc("outputs/create", {
							workspaceId: workspace.id,
							kind: "sheet",
							title,
							content: { kind: "sheet", columns: ["Value"], rows: [[index]] },
						});
						files.set(title, output.id);
						outputIds.push(output.id);
					}
					if (path)
						await rpc("outputs/setFolder", { outputIds, folderPath: path });
				}
				assert.equal(files.size, 500);
				const url = new URL(`/workspace/${workspace.id}`, server.origin);
				if (width === 375) url.searchParams.set("pane", "files");
				await page.goto(url.href);
				const panel = page.getByRole("complementary", {
					name: "Workspace files",
				});
				const scroller = panel.locator(".workspace-outputs-body");
				const row = (path: string) =>
					panel.locator(`[data-folder-path="${path}"]`);
				const toggle = (path: string) =>
					row(path).locator("button[title][aria-expanded]");
				const fileButtons = panel.locator(
					"button[aria-pressed].workspace-outputs-row",
				);
				const toolbar = panel.getByRole("toolbar", { name: "Selected files" });
				const search = panel.getByRole("searchbox");
				const select = async (title: string) => {
					await panel
						.getByRole("button", { name: `Actions for ${title}`, exact: true })
						.click();
					await page
						.getByRole("menuitem", { name: "Select", exact: true })
						.click();
				};
				await panel.getByText("500", { exact: true }).waitFor();
				await row("Projects").waitFor();
				assert.equal(
					await toggle("Projects").getAttribute("aria-expanded"),
					"false",
				);
				assert.equal(await fileButtons.count(), 7);
				const paneHeights = await scroller.evaluate(
					(el) => el.scrollHeight / el.clientHeight,
				);
				assert(
					paneHeights < 2,
					`First open took ${paneHeights.toFixed(2)} panes`,
				);

				await toggle("Projects").click();
				await toggle("Projects/Archive").click();
				await toggle(target).click();
				const titles = () =>
					panel
						.locator(".workspace-outputs-title")
						.filter({ hasText: /^Agreements \d+$/ })
						.allTextContents();
				const firstPage = await titles();
				assert.equal(firstPage.length, 25);
				await select(firstPage[0]!);
				await toolbar.getByRole("button", { name: "Select all shown" }).click();
				await toolbar.getByText("32 selected").waitFor();
				await panel
					.getByRole("button", { name: "Next files", exact: true })
					.click();
				const secondPage = await titles();
				assert.equal(secondPage.length, 15);
				assert(secondPage.every((title) => !firstPage.includes(title)));
				await toolbar.getByText("7 selected").waitFor();
				await toolbar.getByRole("button", { name: "Select all shown" }).click();
				await toolbar.getByText("22 selected").waitFor();
				await toggle(target).click();
				assert.equal((await titles()).length, 0);
				await toolbar.getByText("7 selected").waitFor();
				await toolbar.getByRole("button", { name: "Clear selection" }).click();

				await toggle("Projects").click();
				const folderLink = new URL(url);
				folderLink.searchParams.set("folder", target);
				await page.goto(folderLink.href);
				await panel.getByText(firstPage[0]!, { exact: true }).waitFor();
				assert.equal(
					await toggle(target).getAttribute("aria-expanded"),
					"true",
				);
				assert.equal(
					await toggle("Projects/Archive/Invoices").getAttribute(
						"aria-expanded",
					),
					"false",
				);

				const linkedTitle = secondPage.at(-1)!;
				const fileLink = new URL(url);
				fileLink.searchParams.set(
					"workpiece",
					`output:${files.get(linkedTitle)}`,
				);
				await page.goto(fileLink.href);
				const currentFile = panel
					.getByRole("button", { name: new RegExp(`^${linkedTitle}`) })
					.and(panel.locator("[aria-current=true]"));
				await currentFile.waitFor();
				assert.deepEqual(await titles(), secondPage);

				await search.fill("Agreements");
				await panel.getByRole("group", { name: "Search results" }).waitFor();
				const matches = await titles();
				assert.equal(matches.length, 25);
				await select(matches[0]!);
				await toolbar.getByRole("button", { name: "Select all shown" }).click();
				await toolbar.getByText("25 selected").waitFor();
				if (process.env.OS_BROWSER_PROOF_DIR) {
					await page.screenshot({
						path: `${process.env.OS_BROWSER_PROOF_DIR}/folders-${width}.png`,
					});
				}
				await toolbar.getByRole("button", { name: "Move to folder" }).click();
				const dialog = page.getByRole("dialog", { name: "Move to folder" });
				await dialog
					.getByRole("radio", { name: destination, exact: true })
					.click();
				const move = page.waitForResponse((response) =>
					response.url().endsWith("/outputs/setFolder"),
				);
				await dialog.getByRole("button", { name: "Move", exact: true }).click();
				const result = (await (await move).json()).json;
				assert.deepEqual(
					result.applied
						.map(({ output }: { output: { id: string } }) => output.id)
						.sort(),
					matches.map((title) => files.get(title)).sort(),
				);
				assert.deepEqual(result.refused, []);
				await dialog.waitFor({ state: "hidden" });
				await search.clear();
				await row(destination).getByText("26", { exact: true }).waitFor();
				assert(
					await page.evaluate(
						() => document.documentElement.scrollWidth <= innerWidth,
					),
				);
				console.log(
					`${width}px: 500 files, initial ${paneHeights.toFixed(2)} pane heights, nested folder and file links, page and collapse selection scope, exact 25-file move`,
				);
			} finally {
				await page.close();
			}
		}
	} finally {
		await browser.close();
	}
} finally {
	await server.stop();
}
