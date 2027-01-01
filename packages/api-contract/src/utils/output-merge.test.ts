import { describe, expect, it } from "vite-plus/test";
import type { OsOutputContent } from "@tedix/api-contract/schemas/os-output-content";
import type { OsWorkbookCell } from "@tedix/api-contract/schemas/os-output-workbook";
import { blocksFromRichText } from "./os-document";
import {
	mergeOutputContent as mergeWith,
	type OutputMergePreference,
} from "./output-merge";
import { projectPresentationDeck } from "./presentation-patch";

const mergeOutputContent = (
	base: OsOutputContent,
	mine: OsOutputContent,
	theirs: OsOutputContent,
	prefer?: OutputMergePreference,
) =>
	mergeWith(base, mine, theirs, {
		prefer,
		documentBlocks: blocksFromRichText,
		presentationSlides: projectPresentationDeck,
	});

type Sheet = Extract<OsOutputContent, { kind: "sheet" }>;
type Deck = Extract<OsOutputContent, { kind: "presentation" }>;

const cell = (input: string): OsWorkbookCell => ({ input, value: input });

function sheet(rows: (string | null)[][], active = "s1"): Sheet {
	const workbookRows = rows.map((row) =>
		row.map((value) => (value === null ? null : cell(value))),
	);
	return {
		kind: "sheet",
		columns: ["A", "B", "C"],
		rows: rows.map((row) => row.map((value) => value)),
		workbook: {
			activeSheetId: active,
			sheets: [
				{
					id: "s1",
					name: "Sheet1",
					columns: ["A", "B", "C"].map((label) => ({
						id: label,
						label,
						width: 120,
					})),
					rows: workbookRows,
					frozenRows: 0,
					frozenColumns: 0,
				},
				{
					id: "s2",
					name: "Sheet2",
					columns: [{ id: "A", label: "A", width: 120 }],
					rows: [],
					frozenRows: 0,
					frozenColumns: 0,
				},
			],
		},
	};
}

function setCell(content: Sheet, row: number, column: number, input: string) {
	const next = structuredClone(content);
	next.workbook!.sheets[0]!.rows[row]![column] = cell(input);
	return next;
}

const grid = () =>
	sheet([
		["a", null, null],
		[null, null, null],
		[null, null, null],
		[null, null, null],
		[null, null, null],
	]);

function deck(slides: { id: string; title: string; body?: string }[]): Deck {
	return {
		kind: "presentation",
		slides: [],
		deck: {
			width: 1200,
			height: 675,
			activeSlideId: slides[0]!.id,
			slides: slides.map((slide) => ({
				id: slide.id,
				name: slide.title,
				layout: "blank",
				background: "#ffffff",
				elements: [
					{
						id: `${slide.id}-title`,
						type: "title",
						x: 10,
						y: 10,
						width: 500,
						height: 80,
						text: slide.title,
					},
					{
						id: `${slide.id}-body`,
						type: "bullet",
						x: 10,
						y: 100,
						width: 500,
						height: 300,
						text: slide.body ?? "",
					},
				],
			})),
		},
	};
}

describe("mergeOutputContent: sheets", () => {
	it("refuses to merge an edit into a different row layout, even when the old cell value matches", () => {
		const base = sheet([
			["Zebra", "10"],
			["Apple", "10"],
		]);
		const edit = setCell(base, 0, 1, "17");
		const sorted = structuredClone(base);
		const tab = sorted.workbook!.sheets[0]!;
		tab.rows.reverse();
		tab.rowLayoutId = crypto.randomUUID();

		// The old and new coordinates both held 10, so an ordinary cell merge
		// would see no overlap and silently write 17 into Apple's row.
		expect(mergeOutputContent(base, edit, sorted)).toMatchObject({
			ok: false,
			rowLayoutConflict: true,
		});
		expect(mergeOutputContent(base, sorted, edit, "mine")).toMatchObject({
			ok: false,
			rowLayoutConflict: true,
		});
	});

	it("reports two different values in the same cell", () => {
		const base = setCell(grid(), 2, 0, "Existing entry");
		const result = mergeOutputContent(
			base,
			setCell(base, 2, 1, "x"),
			setCell(base, 2, 1, "y"),
		);
		expect(result.ok).toBe(false);
	});

	it.each([
		["", "3"],
		["Bolts", ""],
	])(
		"does not combine two entries in a previously empty row (%s, %s)",
		(name, amount) => {
			const base = grid();
			const mine = setCell(base, 2, 0, "Bolts");
			const theirs = setCell(setCell(base, 2, 0, name), 2, 1, amount);
			expect(mergeOutputContent(base, mine, theirs)).toEqual({
				ok: false,
				conflicts: ["/workbook/sheets/s1/rows/2"],
			});
		},
	);
});

describe("mergeOutputContent: presentations", () => {
	const base = deck([
		{ id: "one", title: "One" },
		{ id: "two", title: "Two" },
	]);

	it("refuses to drop a slide the other person edited", () => {
		const mine = structuredClone(base);
		mine.deck!.slides.splice(1, 1);
		const theirs = structuredClone(base);
		theirs.deck!.slides[1]!.elements[0]!.text = "Two, edited";
		expect(mergeOutputContent(base, mine, theirs).ok).toBe(false);
	});
});
