import { chromium } from "playwright";
import { localCases } from "../dev/local-fixtures/policies";
import { WORK_ITEMS } from "../dev/local-fixtures/work";
import { startFixtureServer } from "./fixture-server";

const workCase = localCases()[0]!;
const item = WORK_ITEMS.find((row) => row.projectId === workCase.projectId)!;
const path = `/work/cases/${workCase.id}`;
const server = await startFixtureServer(path, { shared: false });
try {
	const browser = await chromium.launch({ headless: true });
	try {
		const page = await browser.newPage({
			viewport: { width: 1440, height: 1000 },
		});
		await page.goto(`${server.origin}${path}`);
		const sections = page.getByRole("tablist", { name: "Work group sections" });
		const progress = page.getByRole("region", {
			name: "Progress",
			exact: true,
		});
		await progress.getByText("No Work linked yet").waitFor();
		await page.getByRole("heading", { name: "Work Item timeline" }).waitFor();

		await sections.getByRole("tab", { name: /^Work Items/ }).click();
		await page.getByRole("button", { name: "Add a Work Item" }).click();
		const attach = page.getByRole("dialog", { name: "Add a Work Item" });
		await attach.getByLabel("Choose a Work Item", { exact: true }).click();
		await page.getByRole("option", { name: item.title, exact: true }).click();
		const rationale = "Tracks the work group’s delivery";
		await attach
			.getByRole("textbox", { name: "Why it belongs here (optional)" })
			.fill(rationale);
		await attach
			.getByRole("button", { name: "Add Work Item", exact: true })
			.click();
		await attach.waitFor({ state: "hidden" });
		const table = page.getByRole("table");
		const row = table.getByRole("row").filter({ hasText: rationale });
		await row.getByRole("link", { name: item.title, exact: true }).waitFor();

		await sections.getByRole("tab", { name: "Overview" }).click();
		await progress.getByText(/of 1 finished/).waitFor();
		await sections.getByRole("tab", { name: /^Work Items/ }).click();
		await row
			.getByRole("button", { name: `Actions for ${item.title}` })
			.click();
		await page
			.getByRole("menuitem", { name: "Remove from work group" })
			.click();
		const remove = page.getByRole("alertdialog", {
			name: "Remove from work group",
		});
		await remove.getByRole("button", { name: "Remove", exact: true }).click();
		await remove.waitFor({ state: "hidden" });
		await page
			.getByText("No Work Items yet", { exact: true })
			.filter({ visible: true })
			.waitFor();
	} finally {
		await browser.close();
	}
} finally {
	await server.stop();
}
