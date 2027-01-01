import assert from "node:assert/strict";
import type { OsWorkbookSheet } from "@tedix/api-contract/schemas/os-output-workbook";
import { spreadsheetSerial } from "@tedix/api-contract/utils/workbook-number-format";
import type { Locator } from "playwright";
import { startEditorTabs } from "./doc-editor-tabs";

const text = (value: string) => ({ input: value, value });
const amount = (value: number) => ({ input: String(value), value });
const serial = (iso: string) => spreadsheetSerial(new Date(`${iso}T00:00:00Z`));
const date = (iso: string) => ({
	input: iso,
	value: serial(iso),
	format: { numberFormat: "date" } as const,
});
const column = (label: string) => ({ id: label, label, width: 100 });
const tab = (
	name: string,
	labels: string[],
	rows: OsWorkbookSheet["rows"],
): OsWorkbookSheet => ({
	id: name,
	name,
	columns: labels.map(column),
	rows,
	frozenRows: 1,
	frozenColumns: 0,
});
const absence: OsWorkbookSheet = {
	...tab(
		"Absence",
		["Date", "Employee", "Next day"],
		[
			["Date", "Employee", "Next day"].map(text),
			[
				date("2026-01-05"),
				{ ...text("Alex"), format: { bold: true } },
				{ ...date("2026-01-06"), input: "=A2+1" },
			],
			[
				date("2026-01-01"),
				text("Sam"),
				{ ...date("2026-01-02"), input: "=DATE(2026,1,2)" },
			],
			[
				null,
				{ ...text("Old policy"), link: "https://example.com/policy/2026" },
			],
		],
	),
	filter: {
		row: 0,
		endRow: 3,
		columns: [0, 1, 2],
		conditions: { "0": { kind: "dateMonth", month: "2026-01" } },
		criteria: {},
		rowOrder: [],
		sort: null,
	},
};
const budget = tab(
	"Budget",
	["Date", "Opening", "Actual", "Total"],
	[
		["Date", "Opening", "Actual", "Total"].map(text),
		[
			date("2026-03-02"),
			{ ...amount(100), format: { numberFormat: "currency" } },
			amount(50),
			{ input: "=SUM(B2:C2)", value: 150 },
		],
		[
			null,
			{ ...text("Receipt"), link: "https://example.com/receipts/2026" },
			{ ...text("Summary"), link: "#'Summary'!A1" },
		],
	],
);
const summary = tab(
	"Summary",
	["Closing balance"],
	[[text("Closing balance")], [{ input: "=Budget!D2", value: 150 }]],
);

for (const width of [1280, 375]) {
	for (const sample of [
		{
			sheet: absence,
			sheets: [absence],
			alignment: "weekday",
			links: "keep",
			calendarFilters: "keep",
			clear: "B2:B3",
			balances: "",
		},
		{
			sheet: budget,
			sheets: [budget, summary],
			alignment: "date",
			links: "remove",
			calendarFilters: "keep",
			clear: "C2:D2",
			balances: "Summary!A2=B2",
		},
	]) {
		const phone = width === 375;
		const tabs = await startEditorTabs({
			kind: "sheet",
			phone: phone ? { width, height: 844 } : undefined,
			ready: "#formula:enabled",
			content: {
				kind: "sheet",
				columns: sample.sheet.columns.map(({ label }) => label),
				rows: sample.sheet.rows.map((row) =>
					row.map((cell) => cell?.value ?? null),
				),
				workbook: { activeSheetId: sample.sheet.id, sheets: sample.sheets },
			},
		});
		try {
			const { frame, page } = await tabs.open();
			const original = await tabs.saved();
			const activate = (target: Locator) =>
				phone ? target.tap() : target.click();
			await activate(frame.getByRole("button", { name: "More actions" }));
			await activate(
				frame.getByRole("menuitem", { name: "Copy into a new year…" }),
			);
			const dialog = frame.getByRole("dialog", {
				name: "Copy into a new year",
			});
			const box = await dialog.boundingBox();
			assert(box && box.x >= 0 && box.x + box.width <= width);
			await dialog.getByLabel("Old year").fill("2026");
			await dialog.getByLabel("New year").fill("2027");
			await dialog.getByLabel("Date alignment").selectOption(sample.alignment);
			await dialog.getByLabel("External links").selectOption(sample.links);
			await dialog
				.getByLabel("Saved calendar filters")
				.selectOption(sample.calendarFilters);
			await dialog
				.getByLabel(`Clear inputs · ${sample.sheet.name}`)
				.fill(sample.clear);
			await dialog
				.getByLabel(`Carry balances · ${sample.sheet.name}`)
				.fill(sample.balances);
			await activate(dialog.getByRole("button", { name: "Preview copy" }));
			await dialog
				.getByRole("heading", { name: "Review Browser test file 2027" })
				.waitFor();
			await dialog.getByText(/example\.com.*2026/).waitFor();
			if (sample.sheet === absence) {
				await dialog.getByText(/2026-01 — Keep/).waitFor();
				await dialog
					.getByText(/Weekday alignment moves this date to 2026-12-31/)
					.waitFor();
				await dialog.getByText(/=DATE\(2026,1,2\)/).waitFor();
			} else {
				await dialog.getByText("Summary!A2 → Budget!B2: 150").waitFor();
				await dialog.getByText(/receipts\/2026 — Remove/).waitFor();
			}
			assert.deepEqual(await tabs.saved(), original);
			if (process.env.TEDIX_YEAR_COPY_PROOF_DIR)
				await dialog.screenshot({
					path: `${process.env.TEDIX_YEAR_COPY_PROOF_DIR}/${sample.sheet.name.toLowerCase()}-${width}.png`,
				});

			const copied = page.waitForResponse(
				(response) =>
					response.url().endsWith("/api/rpc/osWorkspaces/outputs/duplicate") &&
					response.ok(),
			);
			await activate(dialog.getByRole("button", { name: "Create copy" }));
			const { output } = (await (await copied).json()).json;
			assert.notEqual(output.id, tabs.outputId);
			await dialog.getByRole("button", { name: "Open new workbook" }).waitFor();
			const saved = await tabs.saved(output.id);
			assert.equal(saved.revision, 1);
			assert.deepEqual(await tabs.saved(), original);
			const [sheet, second]: OsWorkbookSheet[] = saved.content.workbook.sheets;
			assert.deepEqual(sheet!.rows[0], sample.sheet.rows[0]);
			if (sample.sheet === absence) {
				assert.equal(sheet!.rows[1]?.[0]?.value, serial("2027-01-04"));
				assert.equal(sheet!.rows[1]?.[1]?.value, null);
				assert.equal(sheet!.rows[1]?.[1]?.format?.bold, true);
				assert.equal(sheet!.rows[1]?.[2]?.input, "=A2+1");
				assert.equal(sheet!.rows[1]?.[2]?.value, serial("2027-01-05"));
				assert.equal(sheet!.rows[2]?.[2]?.input, "=DATE(2026,1,2)");
				assert.deepEqual(sheet!.filter, absence.filter);
			} else {
				assert.equal(sheet!.rows[1]?.[0]?.value, serial("2027-03-02"));
				assert.equal(sheet!.rows[1]?.[1]?.input, "150");
				assert.equal(sheet!.rows[1]?.[1]?.format?.numberFormat, "currency");
				assert.equal(sheet!.rows[1]?.[2]?.value, null);
				assert.equal(sheet!.rows[1]?.[3]?.input, "=SUM(B2:C2)");
				assert.equal(sheet!.rows[2]?.[1]?.link, null);
				assert.equal(sheet!.rows[2]?.[2]?.link, "#'Summary'!A1");
				assert.equal(second?.rows[1]?.[0]?.input, "=Budget!D2");
			}
			const opened = page.context().waitForEvent("page");
			await activate(dialog.getByRole("button", { name: "Open new workbook" }));
			const copyPage = await opened;
			await copyPage.waitForURL(
				(url) => url.searchParams.get("workpiece") === `output:${output.id}`,
			);
			await copyPage
				.frameLocator('iframe[title]:not([title=""])')
				.first()
				.frameLocator("iframe")
				.locator("#formula:enabled")
				.waitFor({ timeout: 60_000 });
			console.log(
				`${sample.sheet.name} year copy at ${width}px: review shown, separate workbook saved, original unchanged`,
			);
		} finally {
			await tabs.stop();
		}
	}
}
