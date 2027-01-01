import assert from "node:assert/strict";
import type { SheetContent } from "@tedix/api-contract/schemas/os-output-content";
import { chromium, type Locator } from "playwright";
import { startFixtureServer } from "./fixture-server";

const server = await startFixtureServer("/outputs");
try {
	const browser = await chromium.launch();
	try {
		for (const width of [1440, 375]) {
			const phone = width === 375;
			const page = await browser.newPage({
				viewport: { width, height: 844 },
				locale: "en-US",
				isMobile: phone,
				hasTouch: phone,
				reducedMotion: "reduce",
			});
			try {
				const activate = (target: Locator) =>
					phone ? target.tap() : target.click();
				const rpc = async (procedure: string, input: unknown) => {
					const response = await page.request.post(
						`${server.origin}/api/rpc/osWorkspaces/${procedure}`,
						{ data: { json: input } },
					);
					assert(response.ok(), await response.text());
					return (await response.json()).json;
				};
				const workspaceName = `Fictional budget ${width}`;
				await rpc("workspaces/create", {
					name: workspaceName,
					visibility: "private",
				});
				await page.goto(`${server.origin}/outputs`);
				await activate(page.getByRole("button", { name: "New", exact: true }));
				await activate(
					page.getByRole("menuitem", { name: "Yearly budget", exact: true }),
				);
				const dialog = page.getByRole("dialog", { name: "New yearly budget" });
				await activate(dialog.getByRole("combobox", { name: "Workspace" }));
				await activate(page.getByRole("option", { name: workspaceName }));
				const [created] = await Promise.all([
					page.waitForResponse((response) =>
						response.url().endsWith("/osWorkspaces/outputs/create"),
					),
					activate(dialog.getByRole("button", { name: "Create Sheet" })),
				]);
				assert(created.ok(), await created.text());
				const { output } = (await created.json()).json;
				assert.equal(output.title, "Yearly budget");
				assert.equal(output.kind, "sheet");

				const frame = page
					.frameLocator('iframe[title]:not([title=""])')
					.first()
					.frameLocator("iframe");
				const tab = (name: string) =>
					frame.getByRole("tab", { name, exact: true });
				const cell = (row: number, column: number) =>
					frame.locator(`td[data-row="${row}"][data-column="${column}"]`);
				const textAt = (row: number, column: number, value: string) =>
					cell(row, column).getByText(value, { exact: true }).waitFor();
				const saved = async (): Promise<SheetContent> =>
					(await rpc("outputs/get", { outputId: output.id })).currentRevision
						.content;

				await textAt(2, 2, "No entry");
				assert.equal(
					await tab("Summary").getAttribute("aria-selected"),
					"true",
				);
				const box = await cell(0, 3).boundingBox();
				assert(
					box && box.x >= 0 && box.x + box.width <= width,
					"Summary fits without horizontal scrolling",
				);
				assert.equal(await cell(2, 3).innerText(), "");

				const plans = Array.from({ length: 12 }, (_, month) =>
					Array.from(
						{ length: 6 },
						(_, group) => 20 + month * (group + 1) + group,
					),
				);
				const spending = plans.map((plan, month) =>
					plan.map((value) =>
						month === 0
							? ""
							: month === 1
								? 0
								: month === 2
									? value + 10.25
									: value - 5.5,
					),
				);
				const sum = (values: (number | string)[]) =>
					values.reduce<number>((total, value) => total + Number(value), 0);
				const paste = async (target: Locator, rows: (number | string)[][]) => {
					await activate(target);
					await target.evaluate(
						(element, text) => {
							const clipboardData = new DataTransfer();
							clipboardData.setData("text/plain", text);
							element.dispatchEvent(
								new ClipboardEvent("paste", { bubbles: true, clipboardData }),
							);
						},
						rows.map((row) => row.join("\t")).join("\n"),
					);
				};
				const saveAfter = async (edit: () => Promise<void>) => {
					const [response] = await Promise.all([
						page.waitForResponse((result) =>
							result.url().endsWith("/osWorkspaces/outputs/patch"),
						),
						edit(),
					]);
					assert(response.ok(), await response.text());
				};

				await activate(tab("Plan"));
				await saveAfter(() =>
					paste(cell(0, 1), [
						["Rent", "Power", "Groceries", "Travel", "Care", "Supplies"],
						...plans,
					]),
				);
				await activate(tab("Actual"));
				await textAt(0, 1, "Rent");
				await saveAfter(() => paste(cell(2, 1), spending.slice(1)));
				await activate(tab("Summary"));
				await textAt(2, 2, "No entry");
				await textAt(3, 2, "0.00");
				await textAt(4, 3, "-61.50");

				await page.goto(
					`${server.origin}/workspace/${output.workspaceId}?workpiece=output%3A${output.id}&pane=workpiece`,
				);
				await activate(tab("Summary"));
				await textAt(13, 0, "Dec");
				await textAt(2, 2, "No entry");
				await textAt(3, 2, "0.00");
				await textAt(4, 3, "-61.50");
				await activate(tab("Actual"));
				spending[0] = [18, 19, 20, 21, 22, 23];
				await saveAfter(() => paste(cell(1, 1), [spending[0]!]));
				await activate(tab("Summary"));
				await textAt(2, 2, "123.00");

				const summary = (await saved()).workbook.sheets.find(
					({ name }) => name === "Summary",
				)!;
				const values = (row: number) =>
					summary.rows[row]!.slice(1).map((value) => value?.value);
				for (const [month, plan] of plans.entries()) {
					const expected = sum(spending[month]!);
					assert.deepEqual(values(month + 2), [
						sum(plan),
						expected,
						sum(plan) - expected,
					]);
				}
				const yearPlan = sum(plans.flat());
				const yearActual = sum(spending.flat());
				assert.deepEqual(values(1), [
					yearPlan,
					yearActual,
					yearPlan - yearActual,
				]);

				console.log(
					`PASS ${width}px: created and reopened an ordinary Sheet, renamed six groups, verified each month plus annual totals (plan ${yearPlan}, actual ${yearActual}, left ${yearPlan - yearActual}); blank, zero and overspending visibly distinct`,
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
