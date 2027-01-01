import type { OsWorkbookSheet } from "@tedix/api-contract/schemas/os-output-workbook";
import { sheetChanges } from "@tedix/api-contract/utils/sheet-changes";
import { filteredRows } from "@tedix/api-contract/utils/workbook-filter";
import { afterEach, expect, it } from "vite-plus/test";
import { sheetChangeWords } from "@/lib/sheet-change-words";
import { setOsLocale } from "@/shared/os-locale";

afterEach(() => setOsLocale("en-US"));

const invoices = (
	filter?: Pick<
		NonNullable<OsWorkbookSheet["filter"]>,
		"criteria" | "conditions"
	> & { endRow?: number },
	rows = [
		["Invoice", "Status", "Due date"],
		["INV-101", "Unpaid", "2026-12-01"],
		["INV-102", "Unpaid", "1 Dec"],
		["INV-103", "Paid", "1 Dec"],
	],
) => ({
	workbook: {
		activeSheetId: "main",
		sheets: [
			{
				id: "main",
				name: "Main",
				columns: ["A", "B", "C"].map((label) => ({
					id: label,
					label,
					width: 120,
				})),
				rows: rows.map((row) =>
					row.map((text): OsWorkbookSheet["rows"][number][number] => ({
						input: text,
						value: text,
					})),
				),
				frozenRows: 0,
				frozenColumns: 0,
				...(filter
					? {
							filter: {
								row: 0,
								endRow: 3,
								columns: [],
								rowOrder: [1, 2, 3],
								sort: null,
								...filter,
							},
						}
					: {}),
			},
		],
	},
});

it("says in both languages what a new, changed and removed filter does to the rows", () => {
	const unpaid = invoices({ criteria: { 1: ["s:Unpaid"] } });
	const overdue = invoices({
		criteria: { 1: ["s:Unpaid"] },
		conditions: { 2: { kind: "dateBefore", day: "2027-01-01" } },
	});
	const words = (...pair: Parameters<typeof sheetChanges>) =>
		sheetChanges(...pair).map(sheetChangeWords);

	// Row 4 cannot be compared either, but it is hidden because it is paid.
	expect(words(invoices(), overdue)).toEqual([
		"Show only rows where Status is Unpaid and Due date is before 1 January 2027. Filter range: Rows 2–4. The filter leaves rows outside that range visible. No rows are deleted. Row 3 cannot be compared, because the date is missing or cannot be read. It stays visible, even without a match.",
	]);
	expect(words(overdue, unpaid)).toEqual([
		"Show only rows where Status is Unpaid. Filter range: Rows 2–4. The filter leaves rows outside that range visible. The filter until now: Status is Unpaid and Due date is before 1 January 2027. No rows are deleted.",
	]);
	expect(words(unpaid, invoices())).toEqual([
		"Remove the filter. The rows it hid show again. The filter until now: Status is Unpaid. No rows are deleted.",
	]);

	setOsLocale("de-DE");
	expect(words(invoices(), overdue)).toEqual([
		"Nur Zeilen anzeigen, in denen Status Unpaid ist und Due date vor dem 1. Januar 2027 liegt. Filterbereich: Zeilen 2–4. Der Filter lässt Zeilen außerhalb dieses Bereichs sichtbar. Es werden keine Zeilen gelöscht. Zeile 3 kann nicht verglichen werden, weil das Datum fehlt oder nicht lesbar ist. Sie bleibt sichtbar, auch wenn die Regel nicht zutrifft.",
	]);
	expect(words(overdue, unpaid)[0]).toContain(
		"Nur Zeilen anzeigen, in denen Status Unpaid ist. Filterbereich: Zeilen 2–4. Der Filter lässt Zeilen außerhalb dieses Bereichs sichtbar. Der bisherige Filter: Zeilen, in denen Status Unpaid ist und Due date vor dem 1. Januar 2027 liegt. Es werden keine Zeilen gelöscht.",
	);
	expect(words(unpaid, invoices())[0]).toContain(
		"Filter entfernen. Die ausgeblendeten Zeilen sind wieder sichtbar. Der bisherige Filter: Zeilen, in denen Status Unpaid ist. Es werden keine Zeilen gelöscht.",
	);

	// One unchanged row is gone: the filter must not claim that rows are kept.
	setOsLocale("en-US");
	const shorter = words(
		invoices(),
		invoices({ criteria: { 1: ["s:Unpaid"] } }, [
			["Invoice", "Status", "Due date"],
			["INV-102", "Unpaid", "1 Dec"],
			["INV-103", "Paid", "1 Dec"],
		]),
	);
	expect(shorter).toEqual([
		"Show only rows where Status is Unpaid. Filter range: Rows 2–4. The filter leaves rows outside that range visible.",
		"Row 2 is deleted: INV-101 · Unpaid · 2026-12-01",
	]);
});

it("distinguishes two newly set filters with the same rule and different ranges", () => {
	const rows = [["Status"], ["Unpaid"], ["Paid"], ["Paid"]];
	const before = invoices(undefined, rows);
	const narrow = invoices({ criteria: { 0: ["s:Unpaid"] }, endRow: 2 }, rows);
	const wide = invoices({ criteria: { 0: ["s:Unpaid"] }, endRow: 3 }, rows);
	const words = (after: typeof before) =>
		sheetChanges(before, after).map(sheetChangeWords)[0];

	expect(filteredRows(narrow.workbook.sheets[0]!)).toEqual(new Set([2]));
	expect(filteredRows(wide.workbook.sheets[0]!)).toEqual(new Set([2, 3]));
	expect(words(narrow)).toContain(
		"Filter range: Rows 2–3. The filter leaves rows outside that range visible.",
	);
	expect(words(wide)).toContain(
		"Filter range: Rows 2–4. The filter leaves rows outside that range visible.",
	);

	setOsLocale("de-DE");
	expect(words(narrow)).toContain("Filterbereich: Zeilen 2–3.");
	expect(words(wide)).toContain("Filterbereich: Zeilen 2–4.");
});

it("names the cell and its number format in the review list", () => {
	const before = invoices();
	const after = structuredClone(before);
	const cell = after.workbook.sheets[0]!.rows[0]![0]!;
	after.workbook.sheets[0]!.rows[0]![0] = {
		...cell,
		format: { numberFormat: "currency" },
	};
	const [change] = sheetChanges(before, after);
	expect(sheetChangeWords(change!)).toBe(
		"A1 · Number format: Automatic → Currency",
	);
	setOsLocale("de-DE");
	expect(sheetChangeWords(change!)).toBe(
		"A1 · Zahlenformat: Automatisch → Währung",
	);
});
