import type { OsWorkbookSheet } from "@tedix/api-contract/schemas/os-output-workbook";
import { sheetChanges } from "@tedix/api-contract/utils/sheet-changes";
import { afterEach, expect, it } from "vite-plus/test";
import { sheetChangeWords } from "@/lib/sheet-change-words";
import { setOsLocale } from "@/shared/os-locale";

afterEach(() => setOsLocale("en-US"));

const invoices = (
	filter?: Pick<
		NonNullable<OsWorkbookSheet["filter"]>,
		"criteria" | "conditions"
	>,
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
					row.map((text) => ({ input: text, value: text })),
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
		"Show only rows where Status is Unpaid and Due date is before 1 January 2027. No rows are deleted. Row 3 cannot be compared, because the date is missing or cannot be read. It stays visible, even without a match.",
	]);
	expect(words(overdue, unpaid)).toEqual([
		"Show only rows where Status is Unpaid. The filter until now: Status is Unpaid and Due date is before 1 January 2027. No rows are deleted.",
	]);
	expect(words(unpaid, invoices())).toEqual([
		"Remove the filter. The rows it hid show again. The filter until now: Status is Unpaid. No rows are deleted.",
	]);

	setOsLocale("de-DE");
	expect(words(invoices(), overdue)).toEqual([
		"Nur Zeilen anzeigen, in denen Status Unpaid ist und Due date vor dem 1. Januar 2027 liegt. Es werden keine Zeilen gelöscht. Zeile 3 kann nicht verglichen werden, weil das Datum fehlt oder nicht lesbar ist. Sie bleibt sichtbar, auch wenn die Regel nicht zutrifft.",
	]);
	expect(words(overdue, unpaid)[0]).toContain(
		"Nur Zeilen anzeigen, in denen Status Unpaid ist. Der bisherige Filter: Zeilen, in denen Status Unpaid ist und Due date vor dem 1. Januar 2027 liegt. Es werden keine Zeilen gelöscht.",
	);
	expect(words(unpaid, invoices())[0]).toContain(
		"Filter entfernen. Die ausgeblendeten Zeilen sind wieder sichtbar.",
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
		"Show only rows where Status is Unpaid.",
		"Row 2 is deleted: INV-101 · Unpaid · 2026-12-01",
	]);
});
