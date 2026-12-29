import assert from "node:assert/strict";
import { chromium } from "playwright";
import { startFixtureServer } from "./fixture-server";

const server = await startFixtureServer("/outputs", { shared: false });
try {
	const browser = await chromium.launch();
	try {
		for (const width of [1440, 390]) {
			const phone = width === 390;
			const page = await browser.newPage({
				viewport: { width, height: 850 },
				isMobile: phone,
				hasTouch: phone,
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
				const [first, second, destination] = await Promise.all(
					["One", "Two", "Destination"].map(async (name) => {
						const { workspace } = await rpc("workspaces/create", {
							name: `${name} ${width}`,
							visibility: "org",
						});
						return workspace;
					}),
				);
				const prefix = `Selection proof ${width}`;
				const titles = Array.from(
					{ length: 5 },
					(_, index) => `${prefix} file ${index + 1}`,
				);
				for (const [index, title] of titles.entries()) {
					await rpc("outputs/create", {
						workspaceId: index < 3 ? first.id : second.id,
						kind: "sheet",
						title,
						content: { kind: "sheet", columns: ["Value"], rows: [[index]] },
					});
				}
				await page.goto(`${server.origin}/outputs`);
				await page
					.getByRole("searchbox", { name: "Search files" })
					.fill(prefix);
				for (const title of titles)
					await page.getByText(title, { exact: true }).waitFor();
				if (phone) {
					await page.getByRole("button", { name: "Grid view" }).click();
					await page.getByRole("button", { name: "Select", exact: true }).tap();
				} else {
					await page
						.getByRole("button", { name: `More actions for ${titles[0]}` })
						.click();
					await page
						.getByRole("menuitem", { name: "Select", exact: true })
						.click();
				}
				const bar = page.getByRole("toolbar", { name: "Selected files" });
				const pick = (title: string) =>
					page.getByRole("button", { name: `Select ${title}`, exact: true });
				for (const title of phone ? titles : titles.slice(1)) {
					if (phone) await pick(title).tap();
					else await pick(title).click();
				}
				await bar.getByText("5 selected").waitFor();
				assert.equal(
					await bar.getByRole("button", { name: "Move to folder" }).count(),
					0,
				);
				await bar.getByRole("button", { name: "Archive", exact: true }).click();
				for (const title of titles)
					await page
						.getByText(title, { exact: true })
						.waitFor({ state: "hidden" });

				await page.getByRole("tab", { name: /^Archived/ }).click();
				for (const title of titles)
					await page.getByText(title, { exact: true }).waitFor();
				await page.getByRole("button", { name: "Select", exact: true }).click();
				for (const title of titles) await pick(title).click();
				await bar.getByText("5 selected").waitFor();
				assert.equal(
					await bar
						.getByRole("button", { name: "Archive", exact: true })
						.count(),
					0,
				);
				assert.equal(
					await bar.getByRole("button", { name: "Move to workspace" }).count(),
					0,
				);
				await bar.getByRole("button", { name: "Restore", exact: true }).click();
				for (const title of titles)
					await page
						.getByText(title, { exact: true })
						.waitFor({ state: "hidden" });

				await page.getByRole("tab", { name: /^All/ }).click();
				for (const title of titles)
					await page.getByText(title, { exact: true }).waitFor();
				await page.getByRole("button", { name: "Select", exact: true }).click();
				await bar.getByRole("button", { name: "Select all" }).click();
				await bar.getByRole("button", { name: "Move to workspace" }).click();
				const dialog = page.getByRole("dialog", { name: "Move to workspace" });
				const choice = dialog.getByRole("radio", { name: destination.name });
				await choice.waitFor();
				assert.equal(
					await dialog.getByRole("radio", { name: first.name }).count(),
					0,
				);
				assert.equal(
					await dialog.getByRole("radio", { name: second.name }).count(),
					0,
				);
				await choice.click();
				await dialog.getByRole("button", { name: "Move", exact: true }).click();
				await dialog.waitFor({ state: "hidden" });
				const { items } = await rpc("outputs/list", {
					workspaceId: destination.id,
				});
				assert.deepEqual(
					items.map(({ title }: { title: string }) => title).sort(),
					titles,
				);
				assert(
					await page.evaluate(
						() => document.documentElement.scrollWidth <= innerWidth,
					),
				);
				console.log(
					`Files: archived, restored and moved five files at ${width}px`,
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
