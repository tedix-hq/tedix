import assert from "node:assert/strict";
import { chromium } from "playwright";
import { startFixtureServer } from "./fixture-server";

const server = await startFixtureServer("/workspaces", { shared: false });
try {
	const browser = await chromium.launch();
	try {
		for (const width of [1280, 375]) {
			const page = await browser.newPage({
				viewport: { width, height: 800 },
				hasTouch: width === 375,
				reducedMotion: "reduce",
			});
			await page.goto(`${server.origin}/workspaces`);
			const newWorkspace = page.getByRole("button", { name: "New workspace" });
			const dialog = page.getByRole("dialog", { name: "Create workspace" });
			const access = dialog.getByRole("radiogroup", {
				name: "Who can open this workspace?",
			});
			const organization = access.getByRole("radio", { name: /^Everyone in / });
			const privateAccess = access.getByRole("radio", { name: "Only me" });
			const proof = process.env.TEDIX_PROOF_DIR;

			for (const visibility of ["private", "org"]) {
				await newWorkspace.click();
				assert(
					await organization.isChecked(),
					"starts with organization access",
				);
				await dialog
					.getByText(/People in your organization can open/)
					.waitFor();
				if (visibility === "private") {
					await privateAccess.click();
					assert(await privateAccess.isChecked());
					await dialog.getByText(/Only you can open this workspace/).waitFor();
				}
				await dialog
					.getByRole("textbox", { name: "Name" })
					.fill(`Customer ${visibility} ${width}`);
				const box = await dialog.boundingBox();
				assert(box && box.x >= 0 && box.x + box.width <= width);
				if (proof)
					await dialog.screenshot({
						path: `${proof}/workspace-access-${width}-${visibility}.png`,
					});

				const response = page.waitForResponse((response) =>
					response.url().endsWith("/osWorkspaces/workspaces/create"),
				);
				await dialog.getByRole("button", { name: "Create workspace" }).click();
				const saved = await response;
				assert(saved.ok(), await saved.text());
				const { workspace } = (await saved.json()).json;
				assert.equal(workspace.visibility, visibility);
				await page.waitForURL(`**/workspace/${workspace.id}**`);
				await page.goto(`${server.origin}/workspaces`);
			}
			await page.close();
			console.log(`PASS at ${width} px: access summaries and saved visibility`);
		}
	} finally {
		await browser.close();
	}
} finally {
	await server.stop();
}
