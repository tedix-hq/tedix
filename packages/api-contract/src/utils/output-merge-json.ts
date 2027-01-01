import type { JsonValue } from "../schemas/common";
import {
	hunks,
	same,
	type Hunk,
	type Json,
} from "@tedix/api-contract/utils/output-merge-diff";
import {
	preferredSide,
	type Conflicts,
} from "@tedix/api-contract/utils/output-merge-preference";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { OsWorkbookChoiceList } from "../schemas/os-output-workbook";
import { mergeChoiceLists } from "@tedix/api-contract/utils/sheet-choice-lists";

/** Keys that record what one viewer had open, never content worth a conflict. */
const VIEW_STATE_KEYS = new Set(["activeSheetId", "activeSlideId"]);

/** What a cell keeps of its last calculation. */
const CACHED_CELL_KEYS = new Set(["value", "valueFormat"]);

export function mergeJson(
	base: Json,
	mine: Json,
	theirs: Json,
	path: string,
	conflicts: Conflicts,
): Json {
	if (same(mine, theirs) || same(base, theirs)) return mine;
	if (same(base, mine)) return theirs;
	if (path.startsWith("/workbook/sheets/") && path.endsWith("/choiceLists")) {
		const { lists, conflicted } = mergeChoiceLists(
			(base ?? []) as OsWorkbookChoiceList[],
			(mine ?? []) as OsWorkbookChoiceList[],
			(theirs ?? []) as OsWorkbookChoiceList[],
			conflicts.prefer ?? "mine",
		);
		if (conflicted) conflicts.push(path);
		return lists.length ? lists : undefined;
	}
	if (isRecord(base) && isRecord(mine) && isRecord(theirs))
		return mergeObject(base, mine, theirs, path, conflicts);
	if (Array.isArray(base) && Array.isArray(mine) && Array.isArray(theirs))
		return mergeList(base, mine, theirs, path, conflicts);
	conflicts.push(path || "/");
	return preferredSide(conflicts, mine, theirs);
}

function mergeObject(
	base: { [key: string]: JsonValue },
	mine: { [key: string]: JsonValue },
	theirs: { [key: string]: JsonValue },
	path: string,
	conflicts: Conflicts,
): Json {
	const result: { [key: string]: JsonValue } = {};
	for (const name of new Set([
		...Object.keys(theirs),
		...Object.keys(mine),
		...Object.keys(base),
	])) {
		// A cell's cached value and its format follow whichever side changed its input.
		const cached = CACHED_CELL_KEYS.has(name) && "input" in base;
		const value =
			VIEW_STATE_KEYS.has(name) || cached
				? mergeLoose(base, mine, theirs, name)
				: mergeJson(
						base[name],
						mine[name],
						theirs[name],
						`${path}/${name}`,
						conflicts,
					);
		if (value !== undefined) result[name] = value;
	}
	return result;
}

function mergeLoose(
	base: { [key: string]: JsonValue },
	mine: { [key: string]: JsonValue },
	theirs: { [key: string]: JsonValue },
	name: string,
): Json {
	if (CACHED_CELL_KEYS.has(name))
		return same(base.input, mine.input) ? theirs[name] : mine[name];
	return same(base[name], mine[name]) ? theirs[name] : mine[name];
}

function idOf(value: Json): string | undefined {
	return isRecord(value) && typeof value.id === "string" ? value.id : undefined;
}

function mergeList(
	base: JsonValue[],
	mine: JsonValue[],
	theirs: JsonValue[],
	path: string,
	conflicts: Conflicts,
): Json {
	const lists = [base, mine, theirs];
	if (
		lists.some((list) => list.length > 0) &&
		lists.every((list) => list.every((item) => idOf(item)))
	)
		return mergeById(base, mine, theirs, path, conflicts);
	const typed = (item: JsonValue) =>
		isRecord(item) && typeof item.type === "string";
	if (lists.every((list) => list.every(typed)) && lists.some(hasText))
		return joinWords(
			mergeSequence(
				splitWords(base),
				splitWords(mine),
				splitWords(theirs),
				path,
				conflicts,
				false,
				false,
			) as JsonValue[],
		);
	// A grid row or a row of cells keeps its positions: the same cell is the
	// same index. Typed nodes (document paragraphs) can shift, so they diff.
	if (
		base.length === mine.length &&
		base.length === theirs.length &&
		!lists.some((list) => list.some((item) => isRecord(item) && "type" in item))
	)
		return base.map(
			(item, index) =>
				mergeJson(
					item,
					mine[index],
					theirs[index],
					`${path}/${index}`,
					conflicts,
				) ?? null,
		);
	return mergeSequence(base, mine, theirs, path, conflicts);
}

type TextNode = { type: "text"; text: string; [key: string]: JsonValue };
const isText = (item: Json): item is TextNode =>
	isRecord(item) && item.type === "text" && typeof item.text === "string";
const hasText = (list: JsonValue[]) => list.some(isText);
/** A word, a run of spaces, or one punctuation mark. */
const WORDS = /\s+|[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]/gu;

/** A line of text as one item per word, each keeping its formatting. */
function splitWords(line: JsonValue[]): JsonValue[] {
	return line.flatMap((node) =>
		isText(node)
			? (node.text.match(WORDS) ?? []).map((text) => ({ ...node, text }))
			: [node],
	);
}

/** Put neighbouring words with the same formatting back into one run. */
function joinWords(words: JsonValue[]): JsonValue[] {
	const line: JsonValue[] = [];
	for (const word of words) {
		const last = line[line.length - 1];
		if (
			isText(last) &&
			isText(word) &&
			same({ ...last, text: "" }, { ...word, text: "" })
		)
			line[line.length - 1] = { ...last, text: last.text + word.text };
		else line.push(word);
	}
	return line;
}

function mergeById(
	base: JsonValue[],
	mine: JsonValue[],
	theirs: JsonValue[],
	path: string,
	conflicts: Conflicts,
): Json {
	const byId = (list: JsonValue[]) =>
		new Map(list.map((item) => [idOf(item)!, item]));
	const [b, m, t] = [byId(base), byId(mine), byId(theirs)];
	if (
		b.size !== base.length ||
		m.size !== mine.length ||
		t.size !== theirs.length
	) {
		conflicts.push(`${path}/(duplicate ids)`);
		return preferredSide(conflicts, mine, theirs);
	}
	// Removing an item the other side edited would silently drop that edit.
	const restore: string[] = [];
	for (const [id, original] of b) {
		const kept = m.get(id) ?? t.get(id);
		if (!m.has(id) !== !t.has(id) && kept && !same(original, kept)) {
			conflicts.push(`${path}/${id}`);
			if (preferredSide(conflicts, m, t).has(id)) restore.push(id);
		}
	}
	const order = mergeSequence(
		base.map(idOf) as string[],
		mine.map(idOf) as string[],
		theirs.map(idOf) as string[],
		`${path}/(order)`,
		conflicts,
		false,
	) as string[];
	// The preferred side kept an item the other deleted: put it back where
	// the preferred side has it.
	const preferred = preferredSide(conflicts, mine, theirs);
	for (const id of restore) {
		if (order.includes(id)) continue;
		const before = preferred.slice(
			0,
			preferred.findIndex((x) => idOf(x) === id),
		);
		const anchor = before
			.map(idOf)
			.reverse()
			.find((x) => order.includes(x!));
		order.splice(anchor ? order.indexOf(anchor) + 1 : 0, 0, id);
	}
	return order.map(
		(id) =>
			mergeJson(
				b.get(id),
				m.get(id),
				t.get(id),
				`${path}/${id}`,
				conflicts,
			) as JsonValue,
	);
}

function mergeSequence(
	base: JsonValue[],
	mine: JsonValue[],
	theirs: JsonValue[],
	path: string,
	conflicts: Conflicts,
	recurse = true,
	/** Whether items both sides added at one spot are all kept, theirs first. */
	stack = true,
): Json {
	const left = hunks(base, mine);
	const right = hunks(base, theirs);
	if (!left || !right) {
		conflicts.push(`${path}/(too large)`);
		return preferredSide(conflicts, mine, theirs);
	}
	const touches = (x: Hunk, y: Hunk) =>
		Math.max(x.start, y.start) < Math.min(x.end, y.end) ||
		x.start === y.start ||
		(x.start === x.end && x.start > y.start && x.start < y.end) ||
		(y.start === y.end && y.start > x.start && y.start < x.end);
	const applied: Hunk[] = [...left];
	for (const change of right) {
		const clash = left.find((edit) => touches(edit, change));
		if (!clash) {
			applied.push(change);
			continue;
		}
		const index = applied.indexOf(clash);
		if (
			same(clash.items as JsonValue[], change.items as JsonValue[]) &&
			clash.end === change.end
		)
			continue;
		// Both sides only changed items in place (no inserts or deletes), so each
		// base position still lines up: merge position by position.
		const inPlace = (hunk: Hunk) =>
			hunk.end > hunk.start && hunk.items.length === hunk.end - hunk.start;
		if (
			recurse &&
			inPlace(clash) &&
			inPlace(change) &&
			left.filter((edit) => touches(edit, change)).length === 1
		) {
			const start = Math.min(clash.start, change.start);
			const end = Math.max(clash.end, change.end);
			const at = (hunk: Hunk, i: number) =>
				i >= hunk.start && i < hunk.end ? hunk.items[i - hunk.start] : base[i];
			applied[index] = {
				start,
				end,
				items: base
					.slice(start, end)
					.map((item, offset) =>
						mergeJson(
							item,
							at(clash, start + offset),
							at(change, start + offset),
							`${path}/${start + offset}`,
							conflicts,
						),
					),
			};
			continue;
		}
		// Both sides only added items at the same spot: keep theirs, then mine.
		if (
			stack &&
			clash.start === clash.end &&
			change.start === change.end &&
			clash.start === change.start
		) {
			applied[index] = { ...clash, items: [...change.items, ...clash.items] };
			continue;
		}
		// Both sides rewrote the same single item, perhaps adding items right
		// after it: merge inside the item and keep both sides' additions.
		if (
			recurse &&
			clash.start === change.start &&
			clash.end === clash.start + 1 &&
			change.end === change.start + 1 &&
			clash.items.length >= 1 &&
			change.items.length >= 1
		) {
			applied[index] = {
				...clash,
				items: [
					mergeJson(
						base[clash.start],
						clash.items[0],
						change.items[0],
						`${path}/${clash.start}`,
						conflicts,
					),
					...change.items.slice(1),
					...clash.items.slice(1),
				],
			};
			continue;
		}
		conflicts.push(`${path}/${change.start}`);
		if (conflicts.prefer === "theirs") applied[index] = change;
	}
	applied.sort((x, y) => x.start - y.start || x.end - y.end);
	const result: JsonValue[] = [];
	let cursor = 0;
	for (const edit of applied) {
		result.push(...base.slice(cursor, edit.start));
		result.push(...(edit.items as JsonValue[]));
		cursor = Math.max(cursor, edit.end);
	}
	result.push(...base.slice(cursor));
	return result;
}
