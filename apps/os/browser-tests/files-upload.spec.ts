import assert from "node:assert/strict";
import { chromium } from "playwright";
import { startFixtureServer } from "./fixture-server";

const server = await startFixtureServer("/outputs", { shared: false });
try {
	const browser = await chromium.launch();
	try {
		for (const width of [1280, 375]) {
			const page = await browser.newPage({
				viewport: { width, height: 800 },
				isMobile: width === 375,
				hasTouch: width === 375,
				reducedMotion: "reduce",
			});
			try {
				const workspaceName = `Upload check ${width}`;
				const workspaceResponse = await page.request.post(
					`${server.origin}/api/rpc/osWorkspaces/workspaces/create`,
					{ data: { json: { name: workspaceName, visibility: "private" } } },
				);
				assert(workspaceResponse.ok(), await workspaceResponse.text());
				const { workspace } = (await workspaceResponse.json()).json;
				const first = `uploaded-${width}.txt`;
				const second = `retry-${width}.txt`;
				const invalid = `empty-${width}.txt`;
				const requests: string[] = [];
				await page.route(
					"**/api/rpc/osWorkspaces/resources/requestFileUpload",
					async (route) => {
						const { filename, workspaceId } = route
							.request()
							.postDataJSON().json;
						assert.equal(workspaceId, workspace.id);
						const firstTry = !requests.includes(filename);
						requests.push(filename);
						if (filename !== second || !firstTry) return route.continue();
						await route.fulfill({
							status: 400,
							json: {
								json: {
									code: "BAD_REQUEST",
									message: "Sample upload failed.",
									defined: true,
								},
							},
						});
					},
				);

				await page.goto(`${server.origin}/outputs`);
				await page.getByRole("button", { name: "New", exact: true }).click();
				const chooserPromise = page.waitForEvent("filechooser");
				await page
					.getByRole("menuitem", { name: "Upload", exact: true })
					.click();
				const chooser = await chooserPromise;
				assert(chooser.isMultiple());
				await chooser.setFiles(
					[first, second, invalid].map((name) => ({
						name,
						mimeType: "text/plain",
						buffer: Buffer.from(name === invalid ? "" : "Fixture content"),
					})),
				);
				const dialog = page.getByRole("dialog", { name: "Upload files" });
				const workspaceSelect = dialog.getByRole("combobox", {
					name: "Workspace",
				});
				await workspaceSelect.click();
				await page.getByRole("option", { name: workspaceName }).click();
				await dialog.getByRole("button", { name: "Upload files" }).click();

				const row = (name: string) =>
					dialog.getByRole("listitem").filter({
						has: page.getByText(name, { exact: true }),
					});
				await row(first).getByText("Uploaded", { exact: true }).waitFor();
				await row(second)
					.getByRole("button", { name: `Upload ${second} again` })
					.waitFor();
				await row(invalid)
					.getByText("This file is empty.", { exact: false })
					.waitFor();
				assert(await workspaceSelect.isDisabled());
				assert.equal(await row(first).getByRole("button").count(), 0);
				assert.equal(await row(invalid).getByRole("button").count(), 0);
				const retry = dialog.getByRole("button", {
					name: "Try failed uploads again",
				});
				const bounds = await retry.boundingBox();
				assert(bounds && bounds.x >= 0 && bounds.x + bounds.width <= width);
				await retry.click();
				await row(second).getByText("Uploaded", { exact: true }).waitFor();
				assert.deepEqual(requests.toSorted(), [first, second, second].sort());
				await dialog
					.getByRole("button", { name: "Close", exact: true })
					.last()
					.click();
				await dialog.waitFor({ state: "hidden" });
				await page.getByText(first, { exact: true }).waitFor();
				await page.getByText(second, { exact: true }).waitFor();
				console.log(`Files upload and failed-only retry passed at ${width}px`);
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
