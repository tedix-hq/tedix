import type { Attrs, Node as DocNode } from "@tiptap/pm/model";
import { Fragment, Mark, Slice } from "@tiptap/pm/model";
import {
	EditorState,
	Selection,
	TextSelection,
	type Transaction,
} from "@tiptap/pm/state";
import {
	Mapping,
	ReplaceAroundStep,
	ReplaceStep,
	type Step,
	Transform,
} from "@tiptap/pm/transform";
import { collab, receiveTransaction } from "prosemirror-collab";
import { type ListPlace, listPlace, samePlace } from "./list-places";
import { editsBetween, stepsBetween } from "./steps";
import {
	blockOf,
	type BlockSuggestions,
	type Decide,
	formatAs,
	hasSuggestions,
	isCell,
	isWhole,
	joinLine,
	KINDS,
	lineBefore,
	type LineFormat,
	markOf,
	MARKS,
	marksText,
	plainMarks,
	refuse,
	removeBlock,
	settle,
	suggestedBy,
	type Suggester,
	type SuggestionKind,
	wasMarks,
	without,
	withoutSuggestions,
	withoutThoseOf,
} from "./suggestion-marks";

/** One change a person suggests, as it is accepted or refused. */
export interface Suggestion extends Suggester {
	from: number;
	to: number;
	/** What it adds and removes, for people to read. */
	added: string;
	removed: string;
	/** The words or line it formats, and how, such as "bold". */
	formatted: string;
	styles: string[];
	/** Where the words it adds were before, when it only moves them. */
	moved?: { from: number; to: number };
	/** Whether it is about the place of lines in lists. */
	lists?: boolean;
	/** The other cells of a table column that comes or goes. */
	cells?: { from: number; to: number }[];
}

const LABELS: Record<string, string> = {
	bold: "bold",
	italic: "italic",
	underline: "underline",
	strike: "strikethrough",
	superscript: "superscript",
	subscript: "subscript",
	code: "code",
	link: "link",
	highlight: "highlight",
	color: "text color",
	fontSize: "font size",
	fontFamily: "font",
};
const NOUNS = new Set(["link", "highlight", "color", "fontSize", "fontFamily"]);
/** What words were not before: "bold", "not italic", "font size". */
function wordStyles(node: DocNode): string[] {
	const styles = (marks: readonly Mark[]) =>
		new Map(
			marks.flatMap((mark): [string, unknown][] =>
				mark.type.name === "textStyle"
					? Object.entries(mark.attrs).filter(([, value]) => value)
					: [[mark.type.name, JSON.stringify(mark.attrs)]],
			),
		);
	const [was, now] = [styles(wasMarks(node)), styles(plainMarks(node.marks))];
	return [...new Set([...now.keys(), ...was.keys()])].flatMap((name) =>
		was.get(name) === now.get(name)
			? []
			: !LABELS[name]
				? ["other formatting"]
				: now.has(name)
					? [LABELS[name]]
					: [`${NOUNS.has(name) ? "no" : "not"} ${LABELS[name]}`],
	);
}
const LISTS: Record<string, string> = {
	bulletList: "a bulleted list",
	orderedList: "a numbered list",
	taskList: "a to-do list",
};
function listStyles(was: ListPlace, now: ListPlace): string[] {
	const [before, after] = [was.at(-1), now.at(-1)];
	if (!after) return ["normal text"];
	if (before?.list !== after.list) return [LISTS[after.list]!];
	if (!before.item.checked !== !after.item.checked)
		return [after.item.checked ? "done" : "not done"];
	if (now.length !== was.length)
		return [now.length > was.length ? "one level in" : "one level out"];
	return [after.starts ? "an item of its own" : "part of the item before"];
}
function lineStyles(
	was: LineFormat,
	{ type, attrs }: DocNode,
	place: () => ListPlace,
): string[] {
	const differs = (name: string) =>
		(attrs[name] ?? null) !== (was.attrs[name] ?? null);
	const styles: string[] = was.list ? listStyles(was.list, place()) : [];
	if (type.name === "image" && differs("width")) styles.push("another size");
	if (
		(type.name !== was.type && !(was.list && type.name === "paragraph")) ||
		differs("level") ||
		differs("variant") ||
		differs("caption")
	)
		styles.push(
			type.name === "heading"
				? attrs.variant === "title"
					? "title"
					: `heading ${attrs.level}`
				: type.name === "codeBlock"
					? "code"
					: attrs.caption
						? "a caption"
						: "normal text",
		);
	if (differs("textAlign"))
		styles.push(
			attrs.textAlign === "center"
				? "centered"
				: attrs.textAlign === "justify"
					? "justified"
					: `aligned ${attrs.textAlign ?? "left"}`,
		);
	if (differs("indent")) styles.push("indent");
	return styles.length ? styles : ["other formatting"];
}

/** Every open suggestion, in the document's order. */
export function suggestionsIn(doc: DocNode): Suggestion[] {
	const list: Suggestion[] = [];
	// Where the line before the current one ended.
	let end = -1;
	let lastLine: Suggestion | undefined;
	const add = (
		who: Suggester,
		kind: SuggestionKind,
		from: number,
		to: number,
		text: string,
		styles: string[] = [],
	) => {
		let last = list.findLast(({ by }) => by === who.by);
		if (
			!last ||
			(last.to !== from && last.from !== from) ||
			// Bold words and the heading they are in are two changes.
			(last.formatted && styles.length && `${last.styles}` !== `${styles}`)
		) {
			last = {
				...who,
				from,
				to,
				added: "",
				removed: "",
				formatted: "",
				styles: [],
			};
			list.push(last);
		}
		last.to = Math.max(last.to, to);
		if (kind !== "format")
			last[kind === "insert" ? "added" : "removed"] += text;
		else {
			last.formatted += text;
			last.styles = [...new Set([...last.styles, ...styles])];
		}
	};
	doc.descendants((node, pos) => {
		if (node.isInline || !hasSuggestions(node)) {
			if (!node.isInline)
				end = node.isTextblock ? pos + 1 + node.content.size : -1;
			return false;
		}
		const whole = isWhole(node) || (isCell(node) && !!blockOf(node));
		if (!node.isTextblock && !whole) return true;
		for (const kind of KINDS) {
			const who = suggestedBy(node, kind);
			if (!who || kind === "format") continue;
			const last = list.findLast(({ by }) => by === who.by);
			const column = `[${node.type.name}]`.replace("Header", "Cell");
			if (
				isCell(node) &&
				last?.at === who.at &&
				last[kind === "insert" ? "added" : "removed"] === column
			) {
				(last.cells ??= []).push({ from: pos, to: pos + node.nodeSize });
				continue;
			}
			// The break goes with what this person changed right before it.
			if (last && !whole && last.to === end) last.to = pos;
			add(
				who,
				kind,
				pos,
				whole ? pos + node.nodeSize : pos + 1,
				whole ? column : "\n",
			);
		}
		const format = blockOf(node)?.format;
		if (whole && blockOf(node)) {
			if (format)
				add(
					format,
					"format",
					pos,
					pos + node.nodeSize,
					`[${node.type.name}]`,
					lineStyles(format.was, node, () => []),
				);
			end = -1;
			return false;
		}
		if (!node.isTextblock) return true;
		if (format) {
			const styles = lineStyles(format.was, node, () => listPlace(doc, pos));
			const last = list.findLast(({ by }) => by === format.by);
			// Several lines turned into a list are one change.
			if (
				format.was.list &&
				last?.at === format.at &&
				last === lastLine &&
				`${last.styles}` === `${styles}`
			) {
				last.to = pos + 1;
				last.formatted += `\n${node.textContent}`;
			} else add(format, "format", pos, pos + 1, node.textContent, styles);
			lastLine = undefined;
			if (format.was.list) {
				lastLine = list.findLast(({ by }) => by === format.by)!;
				lastLine.lists = true;
			}
		} else lastLine = undefined;
		node.forEach((child, offset) => {
			const from = pos + 1 + offset;
			for (const kind of KINDS) {
				const who = suggestedBy(child, kind);
				if (who)
					add(
						who,
						kind,
						from,
						from + child.nodeSize,
						child.text ?? (child.type.name === "hardBreak" ? "\n" : "\uFFFC"),
						kind === "format" ? wordStyles(child) : [],
					);
			}
		});
		end = pos + 1 + node.content.size;
		return false;
	});
	// The same words gone in one place and new in another, in one go.
	return list.filter((gone) => {
		const words = gone.removed.trim();
		// Two pictures or tables may differ and still read alike here.
		if (
			words.length < 2 ||
			/\uFFFC|\[\w+\]/.test(words) ||
			gone.added ||
			gone.formatted
		)
			return true;
		const here = list.find(
			(item) =>
				item.by === gone.by &&
				item.at === gone.at &&
				item.added.trim() === words &&
				!item.removed.trim() &&
				!item.moved,
		);
		if (here) here.moved = { from: gone.from, to: gone.to };
		return !here;
	});
}

type Place = Pick<Suggestion, "by" | "from" | "to" | "moved" | "cells">;
const chosen = (accept: boolean, list?: readonly Place[]): Decide => {
	const places = list?.flatMap((item) => [
		item,
		...[...(item.moved ? [item.moved] : []), ...(item.cells ?? [])].map(
			(place) => ({ by: item.by, ...place }),
		),
	]);
	return (kind, who, from, to) =>
		!places ||
		places.some(
			(item) => item.by === who.by && item.from <= from && item.to >= to,
		)
			? (kind !== "delete") === accept
				? "keep"
				: "drop"
			: "leave";
};

/** Accept or refuse these suggestions, or all of them. */
export function decideSuggestions<T extends Transform>(
	tr: T,
	accept: boolean,
	list?: readonly Place[],
): T {
	const { doc } = tr;
	const those = accept || !list ? list : refusable(doc, list);
	settle(tr, chosen(accept, those));
	return tr;
}

/** Accept the first of these and refuse the second, in one change. */
export function decideEach<T extends Transform>(
	tr: T,
	accept: readonly Place[],
	refuse: readonly Place[],
): T {
	const accepted = chosen(true, accept);
	const refused = chosen(false, refusable(tr.doc, refuse));
	settle(tr, (kind, who, from, to) => {
		const first = accepted(kind, who, from, to);
		return first === "leave" ? refused(kind, who, from, to) : first;
	});
	return tr;
}

/**
 * These suggestions, with those they cannot be refused without: where a line
 * was in a nested list means nothing while the line around it is elsewhere.
 */
function refusable(doc: DocNode, list: readonly Place[]): readonly Place[] {
	const moves: Suggestion[][] = [];
	for (const item of suggestionsIn(doc))
		if (item.lists) {
			const last = moves.at(-1);
			if (last && lineBefore(doc, item.from)?.pos === last.at(-1)!.to - 1)
				last.push(item);
			else moves.push([item]);
		}
	if (!moves.length) return list;
	const text = withoutSuggestions(doc);
	const near = moves.filter((group) =>
		group.some((item) => list.some(({ from }) => from === item.from)),
	);
	for (const more of [[], near.flat()]) {
		const tr = new Transform(doc);
		settle(tr, chosen(false, [...list, ...more]));
		if (withoutSuggestions(tr.doc).eq(text)) return [...list, ...more];
	}
	return [...list, ...moves.flat()];
}

/** What is copied: the words as they would be, without those to be deleted. */
export const withoutDeleted = (slice: Slice): Slice => plainSlice(slice, true);

/** The same content as nobody's suggestion. */
export function plainSlice(
	slice: Slice,
	undeleted = false,
	/** Whose addition it becomes. */
	by?: Suggester,
): Slice {
	const strip = (fragment: Fragment): Fragment => {
		const nodes: DocNode[] = [];
		fragment.forEach((node) => {
			if (undeleted && node.isInline && markOf(node, "delete")) return;
			const marks = node.marks.filter(
				({ type }) => !KINDS.some((kind) => MARKS[kind] === type.name),
			);
			if (node.isText)
				nodes.push(
					node.mark(
						by
							? node.type.schema.marks.suggestInsert!.create(by).addToSet(marks)
							: marks,
					),
				);
			else
				nodes.push(
					node.type.create(
						blockOf(node) ? { ...node.attrs, suggest: null } : node.attrs,
						strip(node.content),
						marks,
					),
				);
		});
		return Fragment.fromArray(nodes);
	};
	return new Slice(strip(slice.content), slice.openStart, slice.openEnd);
}

interface Change {
	fromA: number;
	toA: number;
	fromB: number;
	toB: number;
	slice: Slice;
}

/** What a transaction replaced, in the document before (A) and after it (B). */
function changesOf({ mapping, doc }: Transform): Change[] {
	const ranges: { from: number; to: number }[] = [];
	mapping.maps.forEach((map, index) => {
		const rest = mapping.slice(index + 1);
		map.forEach((_from, _to, start, end) => {
			ranges.push({ from: rest.map(start, -1), to: rest.map(end, 1) });
		});
	});
	ranges.sort((a, b) => a.from - b.from);
	const merged: typeof ranges = [];
	for (const range of ranges) {
		const last = merged.at(-1);
		if (last && range.from <= last.to) last.to = Math.max(last.to, range.to);
		else merged.push({ ...range });
	}
	const back = mapping.invert();
	return merged.map(({ from, to }) => ({
		fromA: back.map(from, -1),
		toA: back.map(to, 1),
		fromB: from,
		toB: to,
		slice: doc.slice(from, to),
	}));
}

/** Suggest that `from` to `to` goes. What this person had added goes for real. */
function suggestDeletion(
	tr: Transform,
	from: number,
	to: number,
	me: Suggester,
): void {
	const { doc } = tr;
	const { schema } = doc.type;
	const work: (() => void)[] = [];
	const mine = (node: DocNode) => suggestedBy(node, "insert")?.by === me.by;
	doc.nodesBetween(from, to, (node, pos) => {
		const end = pos + node.nodeSize;
		if (node.isInline) {
			const a = Math.max(pos, from);
			const b = Math.min(end, to);
			if (mine(node)) work.push(() => tr.delete(a, b));
			else if (!suggestedBy(node, "delete"))
				work.push(() =>
					tr.addMark(a, b, schema.marks.suggestDelete!.create(me)),
				);
			return false;
		}
		const mark = () =>
			tr.setNodeAttribute(pos, "suggest", {
				...blockOf(node),
				delete: suggestedBy(node, "delete") ?? me,
			});
		if (isWhole(node) && pos >= from && end <= to) {
			work.push(mine(node) ? () => removeBlock(tr, pos) : mark);
			return false;
		}
		if (node.isTextblock && pos >= from && pos < to)
			work.push(
				mine(node)
					? () => joinLine(tr, pos, (line) => line.content.size === 0)
					: mark,
			);
		return true;
	});
	for (const step of work.reverse()) step();
}

/** Mark everything between `from` and `to` as this person's addition. */
function suggestInsertion(
	tr: Transform,
	from: number,
	to: number,
	me: Suggester,
): void {
	const { doc } = tr;
	const mark = doc.type.schema.marks.suggestInsert!.create(me);
	doc.nodesBetween(from, to, (node, pos) => {
		if (node.isInline) {
			tr.addMark(Math.max(pos, from), Math.min(pos + node.nodeSize, to), mark);
			return false;
		}
		if (pos < from || pos >= to) return true;
		const whole = isWhole(node);
		if (whole || node.isTextblock)
			tr.setNodeAttribute(pos, "suggest", { insert: me });
		if (node.type.name === "tableRow") alignCells(tr, pos);
		return !whole;
	});
}

/** A new row is part of the columns someone suggests to add or delete. */
function alignCells(tr: Transform, pos: number): void {
	const row = tr.doc.nodeAt(pos)!;
	const other = tr.doc
		.resolve(pos)
		.parent.children.find((one) => one !== row && !suggestedBy(one, "insert"));
	if (other?.childCount !== row.childCount) return;
	row.forEach((cell, offset, index) => {
		const suggest = blockOf(other.child(index));
		if (suggest) tr.setNodeAttribute(pos + 1 + offset, "suggest", suggest);
	});
}

/** A suggestion of this person right next to `pos`: a new one there joins it. */
function continued(doc: DocNode, pos: number, me: Suggester): Suggester {
	const { nodeBefore, nodeAfter, parent } = doc.resolve(pos);
	for (const node of [nodeBefore, nodeAfter, parent])
		for (const kind of ["insert", "delete"] as const) {
			const who = node && suggestedBy(node, kind);
			if (who && who.by === me.by) return who;
		}
	return me;
}

/** The first `size` positions of a slice. */
function cutSlice(slice: Slice, size: number): Slice {
	if (!size) return Slice.empty;
	const content = slice.content.cut(0, slice.openStart + size);
	let openEnd = 0;
	for (let { lastChild } = content; lastChild; { lastChild } = lastChild) {
		if (lastChild.isInline || lastChild.isAtom) break;
		openEnd++;
	}
	return new Slice(content, slice.openStart, openEnd);
}

/**
 * Text chosen across different blocks was deleted or typed over: the rest of
 * the last line moves up behind what is new.
 */
function acrossBlocks(doc: DocNode, step: Step): Change[] | null {
	if (!(step instanceof ReplaceAroundStep)) return null;
	const { from, gapFrom, gapTo, to, slice, insert } = step;
	const { parent } = doc.resolve(from);
	if (!parent.isTextblock || doc.textBetween(gapTo, to, "", "\uFFFC"))
		return null;
	const added = cutSlice(slice, insert);
	return [
		{
			fromA: from,
			toA: gapFrom,
			fromB: from,
			toB: from + insert,
			slice: added,
		},
	];
}

/** What an edit replaces, or null when it does more than that. */
function replacements(state: EditorState, tr: Transaction): Change[] | null {
	const { steps } = tr;
	const other = steps.findIndex((step) => !(step instanceof ReplaceStep));
	if (other < 0) return changesOf(tr);
	if (steps.length === 1) return acrossBlocks(state.doc, steps[0]!);
	// Enter at the start of a heading splits it and then restyles the new line.
	const first = steps[0] as ReplaceStep;
	if (other === 0 || (state.selection.empty && first.from !== first.to))
		return null;
	const part = new Transform(state.doc);
	for (const step of steps.slice(0, other)) part.step(step);
	return changesOf(part);
}

/**
 * The same edit as a suggestion by `me`, or null when it cannot be suggested,
 * such as a change of formatting. `typed` is the text of an automatic rule,
 * which is then typed as it is.
 */
export function suggestEdit(
	state: EditorState,
	edit: Transaction,
	person: Suggester,
	typed?: { from: number; to: number; text: string },
): Transaction | null {
	const formatted = typed ? undefined : suggestFormat(state, edit, person);
	if (formatted !== undefined) return formatted;
	const structure =
		suggestColumns(state, edit, person) ?? suggestPlaces(state, edit, person);
	if (structure) return structure;
	if (
		(typed || edit.steps.some((step) => !(step instanceof ReplaceStep))) &&
		withoutThoseOf(edit.doc, person.by).eq(withoutThoseOf(state.doc, person.by))
	)
		// Within what this person added everything is possible.
		return edit;
	const plain = !typed
		? edit
		: typed.text === "\n"
			? state.tr.split(typed.from)
			: state.tr.insertText(typed.text, typed.from, typed.to);
	const changes = replacements(state, plain);
	if (!changes) return null;
	const { tr, selection } = state;
	const placed: { change: Change; at: number; size: number; after: number }[] =
		[];
	for (const change of changes.reverse()) {
		const { fromA, toA, fromB, toB } = change;
		const before = tr.steps.length;
		const me = continued(tr.doc, fromA, person);
		if (toA > fromA) suggestDeletion(tr, fromA, toA, me);
		// New words follow the old ones, or stay in the line they were typed in.
		const $from = state.doc.resolve(fromA);
		const across = $from.parent.isTextblock && toA > $from.end();
		const at = tr.mapping
			.slice(before)
			.map(across ? fromA : toA, across ? -1 : 1);
		let size = 0;
		if (toB > fromB) {
			const start = tr.steps.length;
			// Marked from the start: a tab that only gets the first of these steps,
			// or puts these words back, shows no plain text.
			tr.replace(at, at, plainSlice(change.slice, false, me));
			const end = tr.mapping.slice(start).map(at, 1);
			size = end - at;
			suggestInsertion(tr, at, end, me);
		}
		placed.push({ change, at, size, after: tr.steps.length });
	}
	// Within one line nothing can go wrong. An edit across lines that would
	// change more than this person's own suggestions, such as the cells of a
	// table, is not one yet.
	const inLine = changes.every(({ fromA, toA, slice }) => {
		const $from = state.doc.resolve(fromA);
		return (
			$from.parent.isTextblock &&
			toA <= $from.end() &&
			(slice.content.firstChild?.isInline ?? true)
		);
	});
	if (
		!inLine &&
		!withoutThoseOf(tr.doc, person.by).eq(withoutThoseOf(state.doc, person.by))
	)
		return null;
	const place = (pos: number): number => {
		const found = placed.find(
			({ change }) => change.fromB <= pos && pos <= change.toB,
		);
		if (!found) return tr.mapping.map(plain.mapping.invert().map(pos));
		const { change, at, size, after } = found;
		if (size)
			return tr.mapping
				.slice(after)
				.map(at + Math.min(size, pos - change.fromB));
		// The caret steps over what it deleted, so the key can be pressed again.
		const forward = selection.empty && selection.head === change.fromA;
		return tr.mapping.map(
			forward ? change.toA : change.fromA,
			forward ? 1 : -1,
		);
	};
	const anchor = place(plain.selection.anchor);
	const to = place(plain.selection.head);
	const { size } = tr.doc.content;
	const $anchor = tr.doc.resolve(Math.min(anchor, size));
	const $head = tr.doc.resolve(Math.min(to, size));
	tr.setSelection(
		$anchor.parent.inlineContent && $head.parent.inlineContent
			? TextSelection.between($anchor, $head)
			: Selection.near($head, -1),
	);
	if (edit.storedMarksSet) tr.setStoredMarks(edit.storedMarks);
	if (edit.scrolledIntoView) tr.scrollIntoView();
	// What the editor's parts told each other about the edit still holds.
	const meta = (from: Transaction) =>
		(from as unknown as { meta: Record<string, unknown> }).meta;
	Object.assign(meta(tr), typed ? {} : meta(edit));
	return tr.setMeta("skipTrailingNode", true).setMeta("preventAutolink", true);
}

/** What a change of structure looks like as a suggestion, once it says so. */
function checked(
	state: EditorState,
	tr: Transaction,
	edit: Transaction,
	me: Suggester,
): Transaction | null {
	try {
		tr.doc.check();
		if (
			!withoutThoseOf(tr.doc, me.by).eq(withoutThoseOf(state.doc, me.by)) ||
			!withoutSuggestions(tr.doc).eq(withoutSuggestions(state.doc))
		)
			return null;
	} catch {
		return null;
	}
	if (edit.scrolledIntoView) tr.scrollIntoView();
	return tr;
}

/** Lines that become a list or none, move in or out, or are ticked. */
function suggestPlaces(
	state: EditorState,
	edit: Transaction,
	me: Suggester,
): Transaction | null {
	if (edit.steps.every((step) => step instanceof ReplaceStep)) return null;
	const linesOf = (doc: DocNode) => {
		const lines: { node: DocNode; pos: number }[] = [];
		doc.descendants((node, pos) => {
			if (node.isBlock && (node.isTextblock || node.isAtom))
				lines.push({ node, pos });
			return !node.isTextblock;
		});
		return lines;
	};
	const [before, after] = [linesOf(state.doc), linesOf(edit.doc)];
	if (before.length !== after.length) return null;
	const start = state.doc.content.findDiffStart(edit.doc.content);
	const end = state.doc.content.findDiffEnd(edit.doc.content);
	if (start === null || !end) return null;
	const { tr } = state;
	for (const step of edit.steps) tr.step(step);
	let found = false;
	for (const [index, { node, pos }] of after.entries()) {
		const old = before[index]!;
		// Lines before and after what the edit touched stand where they were.
		if (
			old.pos + old.node.nodeSize < Math.min(start, end.a) ||
			old.pos > Math.max(start, end.a)
		)
			continue;
		const [from, to] = [listPlace(state.doc, old.pos), listPlace(tr.doc, pos)];
		const { suggest, ...attrs } = old.node.attrs as Attrs & {
			suggest?: BlockSuggestions | null;
		};
		const moved = !samePlace(from, to);
		if (!moved && sameLine(old.node, node)) {
			// Lines joined or split on the way may have lost what was suggested.
			if (blockOf(node) !== blockOf(old.node) && blockOf(old.node))
				tr.setNodeAttribute(pos, "suggest", blockOf(old.node));
			continue;
		}
		if (!node.isTextblock) return null;
		found = true;
		const open = suggest?.format;
		if (open && open.by !== me.by) return null;
		const list = open?.was.list ?? from;
		const was: LineFormat = {
			...(open?.was ?? { type: old.node.type.name, attrs }),
			list,
		};
		if (samePlace(list, to)) delete was.list;
		const back =
			!was.list &&
			sameLine(node.type.schema.nodes[was.type]!.create(was.attrs), node);
		const rest = without(suggest ?? null, ["format"]);
		tr.setNodeAttribute(
			pos,
			"suggest",
			back ? rest : { ...rest, format: { ...me, was } },
		);
	}
	if (!found) return null;
	tr.setSelection(Selection.fromJSON(tr.doc, edit.selection.toJSON()));
	return checked(state, tr, edit, me);
}

/** A table column that comes or goes: its cells say so, one in every row. */
function suggestColumns(
	state: EditorState,
	edit: Transaction,
	me: Suggester,
): Transaction | null {
	const { tr } = state;
	for (const [index, step] of edit.steps.entries()) {
		const doc = edit.docs[index]!;
		if (
			!(step instanceof ReplaceStep) ||
			doc.resolve(step.from).parent.type.name !== "tableRow"
		)
			return null;
		// Where that is with the columns still there that go.
		const at = (pos: number, side: number) =>
			tr.mapping.map(
				new Mapping(edit.mapping.maps.slice(0, index)).invert().map(pos, side),
				side,
			);
		if (step.from === step.to) {
			const cells: DocNode[] = [];
			step.slice.content.forEach((cell) =>
				cells.push(
					cell.type.create(
						{ ...cell.attrs, suggest: { insert: me } },
						cell.content,
					),
				),
			);
			tr.insert(at(step.from, 1), cells);
		} else if (!step.slice.size) {
			const [from, to] = [at(step.from, 1), at(step.to, -1)];
			const cells: { node: DocNode; pos: number }[] = [];
			tr.doc.nodesBetween(from, to, (node, pos) => {
				if (!isCell(node)) return true;
				if (pos >= from && pos + node.nodeSize <= to) cells.push({ node, pos });
				return false;
			});
			for (const { node, pos } of cells.reverse())
				if (suggestedBy(node, "insert")?.by === me.by)
					tr.delete(pos, pos + node.nodeSize);
				else
					tr.setNodeAttribute(pos, "suggest", {
						...blockOf(node),
						delete: suggestedBy(node, "delete") ?? me,
					});
		} else return null;
	}
	return tr.docChanged ? checked(state, tr, edit, me) : null;
}

/** Whether two lines look alike, whatever is suggested about them. */
const sameLine = (a: DocNode, b: DocNode) =>
	a.hasMarkup(b.type, { ...b.attrs, suggest: blockOf(a) });

/**
 * An edit that only formats, as a suggestion. Undefined when it does more, or
 * nothing at all; null when it cannot be suggested, such as other formatting
 * for what someone else suggests to format.
 */
function suggestFormat(
	state: EditorState,
	edit: Transaction,
	me: Suggester,
): Transaction | null | undefined {
	const { tr } = state;
	const { schema } = state;
	const work: (() => void)[] = [];
	let possible = true;
	const same = (a: DocNode, b: DocNode, pos: number): boolean => {
		if (a === b) return true;
		if (a.isTextblock) {
			if (!b.isTextblock || a.content.size !== b.content.size) return false;
			const before = a.attrs as Attrs & { suggest?: BlockSuggestions };
			const { suggest, ...attrs } = before;
			const { suggest: _suggest, ...next } = b.attrs;
			if (a.type !== b.type || !a.hasMarkup(a.type, { ...next, suggest })) {
				const open = suggest?.format;
				if (open && open.by !== me.by) possible = false;
				const was = open?.was ?? { type: a.type.name, attrs };
				const back =
					!was.list && sameLine(schema.nodes[was.type]!.create(was.attrs), b);
				// Text that stays may end up in this line, and keeps how it was.
				const mine =
					suggest?.insert?.by === me.by &&
					a.children.every(
						(child) => suggestedBy(child, "insert")?.by === me.by,
					);
				const rest = without(suggest ?? null, ["format"]);
				work.push(() =>
					tr.setNodeMarkup(pos, b.type, {
						...next,
						suggest: back || mine ? rest : { ...rest, format: { ...me, was } },
					}),
				);
			}
			let matches = true;
			a.forEach((child, offset) => {
				if (!matches) return;
				b.nodesBetween(offset, offset + child.nodeSize, (now, at) => {
					const from = Math.max(at, offset);
					const to = Math.min(at + now.nodeSize, offset + child.nodeSize);
					matches &&= child.isText
						? now.isText &&
							child.text!.slice(from - offset, to - offset) ===
								now.text!.slice(from - at, to - at)
						: at === offset && now.mark([]).eq(child.mark([]));
					if (!matches) return false;
					const [had, has] = [plainMarks(child.marks), plainMarks(now.marks)];
					if (Mark.sameSet(had, has)) return false;
					const open = markOf(child, "format");
					if (open && open.attrs.by !== me.by) possible = false;
					const was = open ? wasMarks(child) : had;
					const mine = suggestedBy(child, "insert")?.by === me.by;
					const type = schema.marks.suggestFormat!;
					work.push(() => {
						const [start, end] = [pos + 1 + from, pos + 1 + to];
						formatAs(tr, start, end, has);
						if (mine || Mark.sameSet(was, has)) tr.removeMark(start, end, type);
						else
							tr.addMark(
								start,
								end,
								type.create({ ...me, was: marksText(was) }),
							);
					});
					return false;
				});
			});
			return matches;
		}
		if (a.type.name === "image" && b.type === a.type) {
			const { suggest, ...attrs } = a.attrs as LineFormat["attrs"] & {
				suggest?: BlockSuggestions;
			};
			const open = suggest?.format;
			if (open && open.by !== me.by) possible = false;
			if (suggest?.insert?.by === me.by)
				work.push(() => tr.setNodeMarkup(pos, b.type, b.attrs));
			else
				work.push(() =>
					tr.setNodeMarkup(pos, b.type, {
						...b.attrs,
						suggest: {
							...suggest,
							format: { ...me, was: open?.was ?? { type: "image", attrs } },
						},
					}),
				);
			return true;
		}
		if (!a.sameMarkup(b) || a.childCount !== b.childCount || a.isLeaf)
			return false;
		let at = pos + 1;
		return a.children.every((child, index) => {
			const found = same(child, b.child(index), at);
			at += child.nodeSize;
			return found;
		});
	};
	if (!same(state.doc, edit.doc, -1) || !work.length) return undefined;
	if (!possible) return null;
	for (const step of work) step();
	if (!withoutThoseOf(tr.doc, me.by).eq(withoutThoseOf(state.doc, me.by)))
		return null;
	const { anchor, head } = edit.selection;
	if (edit.selection instanceof TextSelection)
		tr.setSelection(TextSelection.create(tr.doc, anchor, head));
	if (edit.storedMarksSet) tr.setStoredMarks(edit.storedMarks);
	if (edit.scrolledIntoView) tr.scrollIntoView();
	return tr;
}

/**
 * `before`, with everything that is different in `after` as a suggestion by
 * `person`. What cannot be suggested, such as other formatting for a whole
 * line, stays as it was and is counted in `left`.
 */
export function suggestBetween(
	before: DocNode,
	after: DocNode,
	person: Suggester,
): { doc: DocNode; left: number } {
	let state = EditorState.create({ doc: before });
	let left = 0;
	// These steps go from the end to the start, so what became a suggestion
	// never moves the place of the next one.
	for (const step of editsBetween(before, after, true)) {
		try {
			const edit = suggestEdit(state, state.tr.step(step), person);
			if (edit) state = state.apply(edit);
			else left++;
		} catch {
			left++;
		}
	}
	return { doc: state.doc, left };
}

/**
 * The document someone who may only suggest has on screen, made valid behind a
 * newer saved copy: its text and what others suggest are as in `saved`, and
 * whatever else differs is a suggestion of theirs.
 */
export function onlyTheirs(
	screen: DocNode,
	saved: DocNode,
	person: Suggester,
): DocNode {
	const text = withoutThoseOf(saved, person.by);
	if (withoutThoseOf(screen, person.by).eq(text)) return screen;
	const wish = new Transform(screen);
	settle(wish, (kind, who) =>
		who.by === person.by ? (kind === "delete" ? "drop" : "keep") : "leave",
	);
	return suggestBetween(text, wish.doc, person).doc;
}

/** Suggest deleting the break before the line at `pos`; null when it has none. */
export function suggestJoin(
	state: EditorState,
	pos: number,
	person: Suggester,
	forward: boolean,
): Transaction | null {
	const before = lineBefore(state.doc, pos);
	if (!before) return null;
	const { tr } = state;
	const end = before.pos + 1 + before.node.content.size;
	suggestDeletion(tr, pos, pos + 1, continued(state.doc, end, person));
	return tr
		.setSelection(
			Selection.near(
				tr.doc.resolve(
					forward
						? tr.mapping.map(pos + 1)
						: Math.min(end, tr.doc.content.size),
				),
				forward ? 1 : -1,
			),
		)
		.scrollIntoView()
		.setMeta("skipTrailingNode", true);
}

/**
 * The document with suggestions, brought behind changes that something which
 * knows nothing of them made to its text. A suggestion on words that went goes
 * with them. The result always reads as `text`.
 */
export function carrySuggestions(suggested: DocNode, text: DocNode): DocNode {
	const whole = carried(suggested, text);
	if (whole) return whole;
	// One suggestion may stand in the way of the others.
	for (const one of suggestionsIn(suggested)) {
		const tr = new Transform(suggested);
		settle(tr, chosen(false, [one]));
		const rest = carried(tr.doc, text);
		if (rest) return rest;
	}
	return text;
}

function carried(suggested: DocNode, text: DocNode): DocNode | null {
	const refusal = new Transform(suggested);
	settle(
		refusal,
		refuse(() => true),
	);
	if (refusal.doc.eq(text)) return suggested;
	try {
		let state = EditorState.create({
			doc: refusal.doc,
			plugins: [collab({ clientID: "text" })],
		});
		const { tr } = state;
		for (const step of stepsBetween(refusal.doc, text)) tr.step(step);
		state = state.apply(tr);
		const back = refusal.steps
			.map((step, index) => step.invert(refusal.docs[index]!))
			.reverse();
		const { doc } = receiveTransaction(
			state,
			back,
			back.map(() => "suggestions"),
		);
		doc.check();
		return withoutSuggestions(doc).eq(text) ? doc : null;
	} catch {
		return null;
	}
}
