import type {
	OsWorkbookChoiceEdit,
	OsWorkbookChoiceList,
	OsWorkbookRange,
	OsWorkbookSheet,
} from "../schemas/os-output-workbook";

export const SHEET_CHOICE_ERROR = "Choose a value from the list for this cell.";
export const SHEET_CHOICE_PATTERN = /^(?!\s*=)[^,"\u0000-\u001f]+$/;

export class SheetChoiceInputError extends Error {
	constructor() {
		super(SHEET_CHOICE_ERROR);
	}
}

export function choicesFitExcel(choices: string[]) {
	return (
		choices.length >= 1 &&
		choices.length <= 100 &&
		choices.join(",").length <= 255 &&
		choices.every(
			(choice) => choice.trim() && SHEET_CHOICE_PATTERN.test(choice),
		)
	);
}

export function choicesAt(
	sheet: Pick<OsWorkbookSheet, "choiceLists">,
	row: number,
	column: number,
) {
	return sheet.choiceLists
		?.slice()
		.reverse()
		.find(
			({ range }) =>
				row >= range.rowStart &&
				row <= range.rowEnd &&
				column >= range.columnStart &&
				column <= range.columnEnd,
		)?.choices;
}

export function allowsSheetInput(
	sheet: OsWorkbookSheet,
	row: number,
	column: number,
	input: string,
) {
	const choices = choicesAt(sheet, row, column);
	return input === "" || !choices || choices.includes(input);
}

function intersection(a: OsWorkbookRange, b: OsWorkbookRange) {
	const range = {
		rowStart: Math.max(a.rowStart, b.rowStart),
		rowEnd: Math.min(a.rowEnd, b.rowEnd),
		columnStart: Math.max(a.columnStart, b.columnStart),
		columnEnd: Math.min(a.columnEnd, b.columnEnd),
	};
	return range.rowStart <= range.rowEnd && range.columnStart <= range.columnEnd
		? range
		: undefined;
}

/** Keep the rectangles above, below, to the left and to the right of a cut. */
export function subtractChoiceRange(
	range: OsWorkbookRange,
	cut: OsWorkbookRange,
) {
	const overlap = intersection(range, cut);
	if (!overlap) return [range];
	return [
		{ ...range, rowEnd: overlap.rowStart - 1 },
		{ ...range, rowStart: overlap.rowEnd + 1 },
		{
			...overlap,
			columnStart: range.columnStart,
			columnEnd: overlap.columnStart - 1,
		},
		{
			...overlap,
			columnStart: overlap.columnEnd + 1,
			columnEnd: range.columnEnd,
		},
	].filter(
		(part) =>
			part.rowStart <= part.rowEnd && part.columnStart <= part.columnEnd,
	);
}

export function editChoiceLists(
	lists: readonly OsWorkbookChoiceList[],
	{ range, choices }: OsWorkbookChoiceEdit,
) {
	const next = lists.flatMap((list) =>
		subtractChoiceRange(list.range, range).map((part) => ({
			range: part,
			choices: list.choices,
		})),
	);
	if (choices) next.push({ range, choices });
	return next;
}

function equalChoices(a: string[] | null, b: string[] | null) {
	return (
		a === b ||
		(!!a &&
			!!b &&
			a.length === b.length &&
			a.every((choice, i) => choice === b[i]))
	);
}

/** Differences as disjoint cell ranges, even when one edit split an old list. */
function choiceEdits(
	base: OsWorkbookChoiceList[],
	side: OsWorkbookChoiceList[],
) {
	const edits: OsWorkbookChoiceEdit[] = [];
	for (const list of base) {
		let cleared = [list.range];
		for (const { range } of side)
			cleared = cleared.flatMap((part) => subtractChoiceRange(part, range));
		for (const range of cleared) edits.push({ range, choices: null });
	}
	for (const list of side) {
		let added = [list.range];
		for (const old of base)
			if (equalChoices(list.choices, old.choices))
				added = added.flatMap((part) => subtractChoiceRange(part, old.range));
		for (const range of added) edits.push({ range, choices: list.choices });
	}
	return edits;
}

export function mergeChoiceLists(
	base: OsWorkbookChoiceList[],
	mine: OsWorkbookChoiceList[],
	theirs: OsWorkbookChoiceList[],
	prefer: "mine" | "theirs",
) {
	const normalize = (lists: OsWorkbookChoiceList[]) =>
		lists.reduce<OsWorkbookChoiceList[]>(editChoiceLists, []);
	base = normalize(base);
	mine = normalize(mine);
	theirs = normalize(theirs);
	const left = choiceEdits(base, mine);
	const right = choiceEdits(base, theirs);
	const conflicted = left.some((a) =>
		right.some(
			(b) =>
				!equalChoices(a.choices, b.choices) && intersection(a.range, b.range),
		),
	);
	const lists =
		prefer === "mine"
			? left.reduce(editChoiceLists, theirs)
			: right.reduce(editChoiceLists, mine);
	return { lists, conflicted };
}
