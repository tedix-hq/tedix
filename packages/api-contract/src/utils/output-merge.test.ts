import { describe, expect, it } from "vite-plus/test";
import type {
	OsOutputContent,
	OsRichTextNode,
	OsWorkbookCell,
} from "../schemas/os-workspaces";
import { blocksFromRichText } from "./os-document";
import {
	mergeOutputContent as mergeWith,
	type OutputMergePreference,
} from "./output-merge";
import { refreshOsWorkbookPivots } from "./os-workbook-pivot";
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
type Doc = Extract<OsOutputContent, { kind: "document" }>;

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

const paragraph = (text: string): OsRichTextNode => ({
	type: "paragraph",
	content: [{ type: "text", text }],
});

function doc(texts: string[]): Doc {
	return {
		kind: "document",
		blocks: [],
		richText: { type: "doc", content: texts.map(paragraph) },
	};
}

function merged(result: ReturnType<typeof mergeOutputContent>) {
	if (!result.ok) throw new Error(`conflicts: ${result.conflicts.join(", ")}`);
	return result.content;
}

describe("mergeOutputContent: sheets", () => {
	it("keeps edits to different cells and refreshes the projection", () => {
		const base = grid();
		const mine = setCell(base, 0, 0, "mine");
		const theirs = setCell(base, 4, 2, "theirs");
		const result = merged(mergeOutputContent(base, mine, theirs)) as Sheet;
		const rows = result.workbook!.sheets[0]!.rows;
		expect(rows[0]![0]!.input).toBe("mine");
		expect(rows[4]![2]!.input).toBe("theirs");
		expect(result.rows[0]![0]).toBe("mine");
		expect(result.rows[4]![2]).toBe("theirs");
	});

	it("keeps edits to different cells of one row", () => {
		const base = grid();
		const result = merged(
			mergeOutputContent(
				base,
				setCell(base, 1, 0, "left"),
				setCell(base, 1, 1, "right"),
			),
		) as Sheet;
		const row = result.workbook!.sheets[0]!.rows[1]!;
		expect(row.map((value) => value?.input ?? null)).toEqual([
			"left",
			"right",
			null,
		]);
	});
	it("merges chart and pivot metadata with another revision's cell edit", () => {
		const base = grid();
		base.workbook!.sheets[0]!.charts = [
			{
				id: "chart-1",
				type: "line",
				range: "A1:B5",
				title: "Sales",
				xAxisTitle: "",
				yAxisTitle: "",
				legend: true,
				firstRowHeaders: false,
				firstColLabels: true,
				smooth: false,
				x: 400,
				y: 22,
				width: 520,
				height: 320,
			},
		];
		const mine = structuredClone(base);
		mine.workbook!.sheets[0]!.charts!.push({
			...mine.workbook!.sheets[0]!.charts![0]!,
			id: "chart-2",
			type: "area",
		});
		mine.workbook!.sheets[1]!.pivot = {
			sourceSheetId: "s1",
			sourceRange: "A1:C5",
			rowField: "A",
			columnField: "B",
			valueField: "C",
			aggregate: "sum",
			showRowTotals: true,
			showColumnTotals: true,
			filterField: "",
			filterValues: [],
		};
		const theirs = setCell(base, 4, 2, "theirs");
		const result = merged(mergeOutputContent(base, mine, theirs)) as Sheet;
		expect(result.workbook!.sheets[0]!.charts?.map((item) => item.id)).toEqual([
			"chart-1",
			"chart-2",
		]);
		expect(result.workbook!.sheets[1]!.pivot?.sourceSheetId).toBe("s1");
		expect(result.workbook!.sheets[0]!.rows[4]![2]!.input).toBe("theirs");
	});
	it("rebuilds pivot results from two non-overlapping source edits", () => {
		const base = sheet([
			["North", "1", null],
			["South", "2", null],
			[null, null, null],
			[null, null, null],
			[null, null, null],
		]);
		base.workbook!.sheets[0]!.columns[0]!.label = "Region";
		base.workbook!.sheets[0]!.columns[1]!.label = "Amount";
		base.workbook!.sheets[0]!.rows[0]![1] = {
			input: "1",
			value: 1,
		};
		base.workbook!.sheets[0]!.rows[1]![1] = {
			input: "2",
			value: 2,
		};
		base.workbook!.sheets[1]!.pivot = {
			sourceSheetId: "s1",
			sourceRange: "A1:B2",
			rowField: "Region",
			columnField: "",
			valueField: "Amount",
			aggregate: "sum",
			showRowTotals: true,
			showColumnTotals: true,
			filterField: "",
			filterValues: [],
		};
		const withPivot = refreshOsWorkbookPivots(base.workbook!);
		base.workbook = withPivot;
		const mine = structuredClone(base);
		mine.workbook!.sheets[0]!.rows[0]![1] = {
			input: "10",
			value: 10,
		};
		const theirs = structuredClone(base);
		theirs.workbook!.sheets[0]!.rows[1]![1] = {
			input: "20",
			value: 20,
		};
		mine.workbook = refreshOsWorkbookPivots(mine.workbook!);
		theirs.workbook = refreshOsWorkbookPivots(theirs.workbook!);

		const result = merged(mergeOutputContent(base, mine, theirs)) as Sheet;
		expect(
			result.workbook!.sheets[1]!.rows.map((row) =>
				row.map((cell) => cell?.value),
			),
		).toEqual([
			["North", 10],
			["South", 20],
			["Grand Total", 30],
		]);
	});

	it("reports two different values in the same cell", () => {
		const base = grid();
		const result = mergeOutputContent(
			base,
			setCell(base, 2, 1, "x"),
			setCell(base, 2, 1, "y"),
		);
		expect(result.ok).toBe(false);
	});

	it("keeps a row added by one side next to a cell edit by the other", () => {
		const base = grid();
		const mine = structuredClone(base);
		mine.workbook!.sheets[0]!.rows.splice(1, 0, [cell("new"), null, null]);
		const theirs = setCell(base, 3, 1, "edit");
		const rows = (merged(mergeOutputContent(base, mine, theirs)) as Sheet)
			.workbook!.sheets[0]!.rows;
		expect(rows).toHaveLength(6);
		expect(rows[1]![0]!.input).toBe("new");
		expect(rows[4]![1]!.input).toBe("edit");
	});

	/** What a sheet editor does to reach a cell outside the grid. */
	function typeAt(content: Sheet, row: number, column: number, input: string) {
		const next = structuredClone(content);
		const target = next.workbook!.sheets[0]!;
		while (target.columns.length <= column)
			target.columns.push({
				id: `column-${input}-${target.columns.length}`,
				label: String.fromCharCode(65 + target.columns.length),
				width: 120,
			});
		while (target.rows.length <= row)
			target.rows.push(target.columns.map(() => null));
		for (const line of target.rows)
			while (line.length < target.columns.length) line.push(null);
		target.rows[row]![column] = cell(input);
		return next;
	}
	const inputs = (content: OsOutputContent) =>
		(content as Sheet).workbook!.sheets[0]!.rows.map((row) =>
			row.map((value) => value?.input ?? null),
		);

	it("keeps cells both typed below the last row where each typed them", () => {
		const base = grid();
		const mine = typeAt(setCell(base, 1, 1, "kept"), 8, 0, "mine");
		const theirs = typeAt(base, 6, 2, "theirs");
		const result = merged(mergeOutputContent(base, mine, theirs));
		const blankRow = [null, null, null];
		expect(inputs(result)).toEqual([
			["a", null, null],
			[null, "kept", null],
			blankRow,
			blankRow,
			blankRow,
			blankRow,
			[null, null, "theirs"],
			blankRow,
			["mine", null, null],
		]);
		// The same in the other order.
		expect(inputs(merged(mergeOutputContent(base, theirs, mine)))).toEqual(
			inputs(result),
		);
	});

	it("treats a column both added at one position as one column", () => {
		const base = grid();
		const mine = typeAt(base, 0, 4, "mine");
		const theirs = typeAt(typeAt(base, 2, 3, "theirs"), 5, 0, "below");
		const result = merged(mergeOutputContent(base, mine, theirs)) as Sheet;
		const target = result.workbook!.sheets[0]!;
		expect(target.columns.map((column) => column.label)).toEqual([
			"A",
			"B",
			"C",
			"D",
			"E",
		]);
		expect(new Set(target.columns.map((column) => column.id)).size).toBe(5);
		expect(target.columns[3]!.id).toBe(
			theirs.workbook!.sheets[0]!.columns[3]!.id,
		);
		expect(inputs(result)).toEqual([
			["a", null, null, null, "mine"],
			[null, null, null, null, null],
			[null, null, null, "theirs", null],
			[null, null, null, null, null],
			[null, null, null, null, null],
			["below", null, null, null, null],
		]);
		expect(result.columns).toEqual(["A", "B", "C", "D", "E"]);
	});

	it("asks when both typed into the same new cell", () => {
		const base = grid();
		const mine = typeAt(base, 7, 1, "mine");
		const theirs = typeAt(typeAt(base, 7, 1, "theirs"), 9, 0, "more");
		expect(mergeOutputContent(base, mine, theirs).ok).toBe(false);
		const chosen = merged(mergeOutputContent(base, mine, theirs, "mine"));
		expect(inputs(chosen)[7]).toEqual([null, "mine", null]);
		expect(inputs(chosen)[9]).toEqual(["more", null, null]);
	});

	it("does not line rows up by position when one side moved them", () => {
		const base = sheet([
			["a", "1", null],
			["b", "2", null],
			["c", "3", null],
		]);
		// Mine inserts a row in the middle; theirs types below the last row
		// and edits the last row.
		const mine = structuredClone(base);
		mine.workbook!.sheets[0]!.rows.splice(1, 0, [cell("new"), null, null]);
		const theirs = typeAt(setCell(base, 2, 2, "edit"), 4, 0, "below");
		// The edit stays with the row it was made on.
		expect(inputs(merged(mergeOutputContent(base, mine, theirs)))).toEqual([
			["a", "1", null],
			["new", null, null],
			["b", "2", null],
			["c", "3", "edit"],
			[null, null, null],
			["below", null, null],
		]);
	});

	it("does not treat which sheet each person has open as a conflict", () => {
		const base = grid();
		const mine = setCell(base, 0, 1, "m");
		mine.workbook!.activeSheetId = "s2";
		const theirs = setCell(base, 0, 2, "t");
		const result = merged(mergeOutputContent(base, mine, theirs)) as Sheet;
		expect(result.workbook!.activeSheetId).toBe("s2");
	});
});

describe("mergeOutputContent: presentations", () => {
	const base = deck([
		{ id: "one", title: "One" },
		{ id: "two", title: "Two" },
	]);

	it("keeps edits to different slides and re-derives the outline", () => {
		const mine = structuredClone(base);
		mine.deck!.slides[0]!.elements[0]!.text = "One, edited";
		const theirs = structuredClone(base);
		theirs.deck!.slides[1]!.elements[1]!.text = "A point";
		const result = merged(mergeOutputContent(base, mine, theirs)) as Deck;
		expect(result.slides.map((slide) => slide.title)).toEqual([
			"One, edited",
			"Two",
		]);
		expect(result.slides[1]!.bullets).toEqual(["A point"]);
	});

	it("keeps a slide added by each side", () => {
		const add = (title: string) => {
			const next = structuredClone(base);
			next.deck!.slides.push(deck([{ id: title, title }]).deck!.slides[0]!);
			return next;
		};
		const result = merged(
			mergeOutputContent(base, add("mine"), add("theirs")),
		) as Deck;
		expect(result.deck!.slides.map((slide) => slide.id)).toEqual([
			"one",
			"two",
			"theirs",
			"mine",
		]);
	});

	it("keeps a reorder next to an edit", () => {
		const mine = structuredClone(base);
		mine.deck!.slides.reverse();
		const theirs = structuredClone(base);
		theirs.deck!.slides[0]!.background = "#000000";
		const result = merged(mergeOutputContent(base, mine, theirs)) as Deck;
		expect(result.deck!.slides.map((slide) => slide.id)).toEqual([
			"two",
			"one",
		]);
		expect(result.deck!.slides[1]!.background).toBe("#000000");
	});

	it("refuses to drop a slide the other person edited", () => {
		const mine = structuredClone(base);
		mine.deck!.slides.splice(1, 1);
		const theirs = structuredClone(base);
		theirs.deck!.slides[1]!.elements[0]!.text = "Two, edited";
		expect(mergeOutputContent(base, mine, theirs).ok).toBe(false);
	});

	it("reports two edits to the same element field", () => {
		const mine = structuredClone(base);
		mine.deck!.slides[0]!.elements[0]!.text = "A";
		const theirs = structuredClone(base);
		theirs.deck!.slides[0]!.elements[0]!.text = "B";
		expect(mergeOutputContent(base, mine, theirs).ok).toBe(false);
	});
});

describe("mergeOutputContent: documents", () => {
	const base = doc(["first", "second", "third", "fourth"]);
	const texts = (content: OsOutputContent) =>
		(content as Doc).richText!.content.map(
			(node) => node.content?.[0]?.text ?? "",
		);

	it("keeps edits to different paragraphs and rebuilds blocks", () => {
		const mine = doc(["first, mine", "second", "third", "fourth"]);
		const theirs = doc(["first", "second", "third, theirs", "fourth"]);
		const result = merged(mergeOutputContent(base, mine, theirs)) as Doc;
		expect(texts(result)).toEqual([
			"first, mine",
			"second",
			"third, theirs",
			"fourth",
		]);
		expect(result.blocks.length).toBe(4);
	});

	it("keeps an insert and a delete in different places", () => {
		const mine = doc(["first", "new", "second", "third", "fourth"]);
		const theirs = doc(["first", "second", "third"]);
		expect(texts(merged(mergeOutputContent(base, mine, theirs)))).toEqual([
			"first",
			"new",
			"second",
			"third",
		]);
	});

	it("reports two edits to the same paragraph", () => {
		const mine = doc(["first", "second A", "third", "fourth"]);
		const theirs = doc(["first", "second B", "third", "fourth"]);
		expect(mergeOutputContent(base, mine, theirs).ok).toBe(false);
	});
});

describe("mergeOutputContent: one paragraph, word by word", () => {
	const line = (...content: OsRichTextNode[]): Doc => ({
		kind: "document",
		blocks: [],
		richText: { type: "doc", content: [{ type: "paragraph", content }] },
	});
	const t = (text: string, ...marks: string[]): OsRichTextNode => ({
		type: "text",
		text,
		...(marks.length ? { marks: marks.map((type) => ({ type })) } : {}),
	});
	const runs = (content: OsOutputContent) =>
		(content as Doc).richText!.content[0]!.content!;
	const base = line(t("The launch is on Monday and the owner is Ada."));

	it("keeps both changes when they touch different words", () => {
		const mine = line(t("The launch is on Friday and the owner is Ada."));
		const theirs = line(t("The launch is on Monday and the owner is Bob."));
		const result = merged(mergeOutputContent(base, mine, theirs)) as Doc;
		expect(runs(result)).toEqual([
			t("The launch is on Friday and the owner is Bob."),
		]);
		expect(result.blocks).toEqual([
			{
				type: "paragraph",
				text: "The launch is on Friday and the owner is Bob.",
			},
		]);
	});

	it("keeps words one added and words the other removed", () => {
		const mine = line(
			t("The public launch is on Monday and the owner is Ada."),
		);
		const theirs = line(t("The launch is on Monday."));
		expect(runs(merged(mergeOutputContent(base, mine, theirs)))).toEqual([
			t("The public launch is on Monday."),
		]);
	});

	it("asks when both changed the same word", () => {
		const mine = line(t("The launch is on Friday and the owner is Ada."));
		const theirs = line(t("The launch is on Sunday and the owner is Ada."));
		const result = mergeOutputContent(base, mine, theirs);
		expect(result.ok).toBe(false);
		expect(result.conflicts).toHaveLength(1);
	});

	it("asks when both typed at the same spot", () => {
		const mine = line(t("The launch is on Monday and the owner is Ada. Mine."));
		const theirs = line(
			t("The launch is on Monday and the owner is Ada. Theirs."),
		);
		expect(mergeOutputContent(base, mine, theirs).ok).toBe(false);
	});

	it("takes the chosen side only for the words both changed", () => {
		const mine = line(t("The launch is on Friday and the owner is Ada!"));
		const theirs = line(t("Our launch is on Sunday and the owner is Ada."));
		for (const [prefer, text] of [
			["mine", "Our launch is on Friday and the owner is Ada!"],
			["theirs", "Our launch is on Sunday and the owner is Ada!"],
		] as const) {
			const result = mergeOutputContent(base, mine, theirs, prefer);
			if (!result.ok) throw new Error("expected a merge");
			expect(runs(result.content)).toEqual([t(text)]);
			expect(result.conflicts).toHaveLength(1);
		}
	});

	it("keeps formatting one added next to a word the other changed", () => {
		const mine = line(
			t("The launch is on "),
			t("Monday", "bold"),
			t(" and the owner is Ada."),
		);
		const theirs = line(t("The launch is on Monday and the owner is Bob."));
		expect(runs(merged(mergeOutputContent(base, mine, theirs)))).toEqual([
			t("The launch is on "),
			t("Monday", "bold"),
			t(" and the owner is Bob."),
		]);
	});

	it("keeps existing formatting, links and line breaks around both changes", () => {
		const link: OsRichTextNode = {
			type: "text",
			text: "the plan",
			marks: [{ type: "link", attrs: { href: "https://example.com" } }],
		};
		const formatted = (first: string, last: string) =>
			line(
				t(`${first} `),
				t("important", "bold", "italic"),
				t(" note in "),
				link,
				{ type: "hardBreak" },
				t(`Second ${last}.`),
			);
		const result = merged(
			mergeOutputContent(
				formatted("An", "line"),
				formatted("One", "line"),
				formatted("An", "row"),
			),
		);
		expect(runs(result)).toEqual(runs(formatted("One", "row")));
	});

	it("asks when one changed a word the other reformatted", () => {
		const mine = line(
			t("The launch is on "),
			t("Monday", "bold"),
			t(" and the owner is Ada."),
		);
		const theirs = line(t("The launch is on Tuesday and the owner is Ada."));
		expect(mergeOutputContent(base, mine, theirs).ok).toBe(false);
	});

	it("merges inside a paragraph while other paragraphs change too", () => {
		const three = (a: string, b: string, c: string) => doc([a, b, c]);
		const result = merged(
			mergeOutputContent(
				three("one two three", "middle", "end"),
				three("one 2 three", "middle", "end, mine"),
				three("one two 3", "centre", "end"),
			),
		) as Doc;
		expect(
			result.richText!.content.map((node) => node.content![0]!.text),
		).toEqual(["one 2 3", "centre", "end, mine"]);
	});
});

describe("mergeOutputContent: identities", () => {
	const cases: OsOutputContent[] = [
		setCell(grid(), 1, 1, "x"),
		deck([{ id: "one", title: "Changed" }]),
		doc(["only"]),
	];
	const bases: OsOutputContent[] = [
		grid(),
		deck([{ id: "one", title: "One" }]),
		doc(["first", "second"]),
	];
	it("returns the changed side when the other side made no change", () => {
		cases.forEach((changed, index) => {
			const base = bases[index]!;
			const strip = (content: OsOutputContent) =>
				JSON.parse(JSON.stringify(content)) as OsOutputContent;
			const one = merged(mergeOutputContent(base, changed, base));
			const two = merged(mergeOutputContent(base, base, changed));
			expect(strip(one)).toEqual(strip(two));
		});
	});

	it("refuses mismatched kinds and videos", () => {
		expect(mergeOutputContent(grid(), doc(["a"]), grid()).ok).toBe(false);
	});
});

describe("mergeOutputContent: choosing a side for overlapping edits", () => {
	it("keeps every non-overlapping edit and takes the chosen side on the overlap", () => {
		const base = grid();
		const mine = setCell(setCell(base, 2, 1, "mine"), 0, 0, "only mine");
		const theirs = setCell(setCell(base, 2, 1, "theirs"), 4, 2, "only theirs");
		const keepMine = mergeOutputContent(base, mine, theirs, "mine");
		const keepTheirs = mergeOutputContent(base, mine, theirs, "theirs");
		const inputs = (result: typeof keepMine) => {
			if (!result.ok) throw new Error("expected a merge");
			const rows = (result.content as Sheet).workbook!.sheets[0]!.rows;
			return [rows[2]![1]!.input, rows[0]![0]!.input, rows[4]![2]!.input];
		};
		expect(inputs(keepMine)).toEqual(["mine", "only mine", "only theirs"]);
		expect(inputs(keepTheirs)).toEqual(["theirs", "only mine", "only theirs"]);
		expect(keepMine.conflicts.length).toBeGreaterThan(0);
	});

	it("keeps a slide the chosen side edited after the other deleted it", () => {
		const base = deck([
			{ id: "one", title: "One" },
			{ id: "two", title: "Two" },
			{ id: "three", title: "Three" },
		]);
		const mine = structuredClone(base);
		mine.deck!.slides.splice(1, 1);
		const theirs = structuredClone(base);
		theirs.deck!.slides[1]!.elements[0]!.text = "Two, edited";
		const kept = mergeOutputContent(base, mine, theirs, "theirs");
		if (!kept.ok) throw new Error("expected a merge");
		expect((kept.content as Deck).slides.map((slide) => slide.title)).toEqual([
			"One",
			"Two, edited",
			"Three",
		]);
		const dropped = mergeOutputContent(base, mine, theirs, "mine");
		if (!dropped.ok) throw new Error("expected a merge");
		expect(
			(dropped.content as Deck).slides.map((slide) => slide.title),
		).toEqual(["One", "Three"]);
	});

	it("takes the chosen paragraph text", () => {
		const base = doc(["a", "b"]);
		const result = mergeOutputContent(
			base,
			doc(["a", "b mine"]),
			doc(["a theirs", "b theirs"]),
			"mine",
		);
		if (!result.ok) throw new Error("expected a merge");
		expect(
			(result.content as Doc).richText!.content.map(
				(node) => node.content?.[0]?.text,
			),
		).toEqual(["a theirs", "b mine"]);
	});
});
