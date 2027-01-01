import assert from "node:assert/strict";
import { chromium } from "playwright";
import { startFixtureServer } from "./fixture-server";

const server = await startFixtureServer("/outputs", { shared: false });
try {
	const browser = await chromium.launch();
	try {
		for (const width of [1440, 375]) {
			const page = await browser.newPage({
				viewport: { width, height: 850 },
				isMobile: width === 375,
				hasTouch: width === 375,
				reducedMotion: "reduce",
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
				const screenshot = async (name: string) => {
					const directory = process.env.OS_BROWSER_PROOF_DIR;
					if (directory)
						await page.screenshot({
							path: `${directory}/${name}-${width}.png`,
						});
				};
				const { workspace } = await rpc("workspaces/create", {
					name: "Fictional Records",
					visibility: "org",
				});
				const folder = `Agreements ${width}`;
				const path = `Projects/${folder}`;
				const childPath = `${path}/Signed`;
				const files = [];
				for (const [title, folderPath] of [
					["Framework agreement", path],
					["Supplier agreement", childPath],
					[`Individually archived ${width}`, childPath],
				]) {
					const { output } = await rpc("outputs/create", {
						workspaceId: workspace.id,
						kind: "document",
						title,
						content: { kind: "document", blocks: [] },
					});
					await rpc("outputs/setFolder", { outputId: output.id, folderPath });
					files.push(output.id);
				}
				await rpc("outputs/archive", { outputId: files[2] });
				await rpc("outputs/archive", {
					folder: { workspaceId: workspace.id, path, expectedCount: 2 },
				});

				await page.goto(`${server.origin}/outputs`);
				if (width === 375) {
					await page.getByRole("button", { name: /^Filter by type:/ }).click();
					await page.getByRole("menuitem", { name: /^Archived/ }).click();
				} else await page.getByRole("tab", { name: /^Archived/ }).click();
				const search = page.getByRole("searchbox", { name: "Search files" });
				await search.fill(folder);
				const row = page.getByRole("button", {
					name: `Preview folder ${path}`,
				});
				await row.waitFor();
				assert.equal(await row.count(), 1);
				assert.equal(
					await page.getByText("Supplier agreement", { exact: true }).count(),
					0,
				);
				await screenshot("archived-folder-entry");
				await row.click();
				const dialog = page.getByRole("dialog", { name: path });
				await dialog
					.getByRole("link", { name: "Supplier agreement" })
					.waitFor();
				assert.equal(
					await dialog.getByText(childPath, { exact: true }).count(),
					1,
				);
				assert.equal(
					await dialog.getByText(`Individually archived ${width}`).count(),
					0,
				);
				await screenshot("archived-folder-preview");
				assert(
					await dialog.evaluate(
						(element) =>
							element.getBoundingClientRect().right <= window.innerWidth &&
							[...element.querySelectorAll("button")].every(
								(button) =>
									button.getBoundingClientRect().right <= window.innerWidth,
							),
					),
				);

				await rpc("outputs/rename", {
					outputId: files[1],
					title: "Supplier agreement revised",
				});
				await dialog
					.getByRole("button", { name: "Restore folder (2)", exact: true })
					.click();
				await dialog.getByText("1 restored · 1 not restored").waitFor();
				await dialog
					.getByRole("status")
					.getByText("Supplier agreement", { exact: true })
					.waitFor();
				await dialog
					.getByRole("link", { name: "Supplier agreement revised" })
					.waitFor();
				await screenshot("archived-folder-partial");
				await dialog
					.getByRole("button", { name: "Restore folder (1)", exact: true })
					.click();
				await dialog.waitFor({ state: "hidden" });
				await row.waitFor({ state: "hidden" });

				await search.fill(`Individually archived ${width}`);
				await page
					.getByRole("button", {
						name: `More actions for Individually archived ${width}`,
					})
					.click();
				await page
					.getByRole("menuitem", { name: "Restore", exact: true })
					.click();
				await page
					.getByText(`Individually archived ${width}`, { exact: true })
					.waitFor({ state: "hidden" });
				const { items } = await rpc("outputs/list", {
					workspaceId: workspace.id,
					status: "active",
				});
				assert.deepEqual(
					files.map(
						(id) =>
							items.find((file: { id: string }) => file.id === id)?.folderPath,
					),
					[path, childPath, childPath],
				);
				console.log(
					`${width}px: one folder entry, nested preview, named partial restore, retry and single-file restore`,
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
