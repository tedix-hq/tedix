import type { Mark, Node as DocNode, Schema } from "@tiptap/pm/model";
import { Fragment, Slice } from "@tiptap/pm/model";
import {
	EditorState,
	Selection,
	TextSelection,
	type Transaction,
} from "@tiptap/pm/state";
import {
	ReplaceAroundStep,
	ReplaceStep,
	type Step,
	Transform,
} from "@tiptap/pm/transform";
import { collab, receiveTransaction } from "prosemirror-collab";
import { stepsBetween } from "./doc-steps";

/**
 * Suggested changes in a document.
 *
 * A suggestion lives in the document itself: words someone added carry the
 * `suggestInsert` mark, words they want gone `suggestDelete`. A line or a whole
 * block has no letters to mark, so it says it in its `suggest` attribute:
 * - on a line of text it is about the break before that line. An added line is
 *   joined to the one before when refused, a deleted one when accepted;
 * - on a table, a picture or another whole part it is about that part.
 *
 * `withoutSuggestions` is the document with every open suggestion refused. It
 * is the document's text: what is saved, exported and searched.
 */

export interface Suggester {
	by: string;
	name: string;
	/** When, as an ISO time. */
	at: string;
}
export type SuggestionKind = "insert" | "delete";
export type BlockSuggestions = Partial<Record<SuggestionKind, Suggester>>;

const MARKS = { insert: "suggestInsert", delete: "suggestDelete" } as const;
const KINDS = ["insert", "delete"] as const;
/** Parts that are added and removed as one, whatever is in them. */
const isWhole = (node: DocNode) =>
	node.isBlock &&
	(node.isAtom || node.type.name === "table" || node.type.name === "details");
/** A line inside one of these never joins a line outside of it. */
const CLOSED = /^(tableCell|tableHeader|details\w*)$/;

/** Let every part of a document carry suggestions, code included. */
export function allowSuggestions(schema: Schema): Schema {
	const types = KINDS.map((kind) => schema.marks[MARKS[kind]]!);
	for (const node of Object.values(schema.nodes)) {
		const { markSet } = node;
		if (node.inlineContent && markSet)
			node.markSet = [...new Set([...markSet, ...types])];
	}
	for (const mark of Object.values(schema.marks)) {
		if (types.includes(mark)) continue;
		// `excludes` reads this list; it has no public way to leave one out.
		const own = mark as unknown as { excluded: (typeof mark)[] };
		own.excluded = own.excluded.filter((other) => !types.includes(other));
	}
	return schema;
}

const markOf = (node: DocNode, kind: SuggestionKind): Mark | undefined =>
	node.marks.find(({ type }) => type.name === MARKS[kind]);
const blockOf = (node: DocNode): BlockSuggestions | null =>
	(node.attrs.suggest as BlockSuggestions | null | undefined) ?? null;
const suggestedBy = (node: DocNode, kind: SuggestionKind) =>
	node.isInline
		? (markOf(node, kind)?.attrs as Suggester | undefined)
		: blockOf(node)?.[kind];

/** Words, or the break before a line, that someone suggests adding. */
export const isAddition = (node: DocNode): boolean =>
	!!suggestedBy(node, "insert");

const known = new WeakMap<DocNode, boolean>();
export function hasSuggestions(doc: DocNode): boolean {
	let found = known.get(doc);
	if (found === undefined) {
		// Parts that did not change are the same objects, already looked at.
		found =
			KINDS.some((kind) => suggestedBy(doc, kind)) ||
			doc.children.some(hasSuggestions);
		known.set(doc, found);
	}
	return found;
}

/** What becomes of one marked part: it stays as text, goes, or stays open. */
type Verdict = "keep" | "drop" | "leave";
type Decide = (
	kind: SuggestionKind,
	who: Suggester,
	from: number,
	to: number,
) => Verdict;

const without = (
	suggestions: BlockSuggestions | null,
	kinds: readonly SuggestionKind[],
): BlockSuggestions | null => {
	const rest = Object.fromEntries(
		Object.entries(suggestions ?? {}).filter(
			([kind]) => !kinds.includes(kind as SuggestionKind),
		),
	);
	return Object.keys(rest).length ? rest : null;
};

/** The line right before position `pos` that a line there can join. */
function lineBefore(
	doc: DocNode,
	pos: number,
): { node: DocNode; pos: number } | null {
	const $pos = doc.resolve(pos);
	for (let depth = $pos.depth; depth >= 0; depth--) {
		const index = $pos.index(depth);
		if (index > 0) {
			let node = $pos.node(depth).child(index - 1);
			let end = $pos.posAtIndex(index, depth);
			while (!node.isTextblock) {
				if (isWhole(node) || !node.lastChild) return null;
				node = node.lastChild;
				end--;
			}
			return { node, pos: end - node.nodeSize };
		}
		if (CLOSED.test($pos.node(depth).type.name)) return null;
	}
	return null;
}

/** Remove the block at `pos`, with every part around it that this empties. */
function removeBlock(tr: Transform, pos: number): void {
	const node = tr.doc.nodeAt(pos)!;
	let from = pos;
	let to = pos + node.nodeSize;
	const $pos = tr.doc.resolve(pos);
	for (let { depth } = $pos; depth > 0; depth--) {
		if (
			$pos.node(depth).childCount > 1 ||
			CLOSED.test($pos.node(depth).type.name)
		)
			break;
		from--;
		to++;
	}
	const parent = tr.doc.resolve(from).parent;
	if (parent.childCount === 1) {
		// The last block of a document or a cell stays, as an empty line.
		tr.replaceWith(from, to, tr.doc.type.schema.nodes.paragraph!.create());
	} else tr.delete(from, to);
}

/** Take back the break before the line at `pos`. */
function joinLine(
	tr: Transform,
	pos: number,
	/** Whether everything in a line is about to go. */
	emptied: (node: DocNode, pos: number) => boolean,
	/** Told when an empty line before gave its place to this one. */
	replaced?: (from: number, to: number) => void,
): void {
	const line = tr.doc.nodeAt(pos)!;
	const before = lineBefore(tr.doc, pos);
	const $pos = tr.doc.resolve(pos);
	const alone = (() => {
		// An empty first line of a list item with more in it still has to join.
		for (let { depth } = $pos; depth > 0; depth--) {
			if ($pos.node(depth).childCount > 1) return $pos.index(depth) > 0;
			if (CLOSED.test($pos.node(depth).type.name)) return true;
		}
		return true;
	})();
	if (line.content.size === 0 && (alone || !before))
		return removeBlock(tr, pos);
	if (!before) {
		// With only words others added in it, or right behind a part someone else
		// added, the line now goes with theirs.
		const others = line.children.map((node) => suggestedBy(node, "insert"));
		const behind = $pos.nodeBefore && suggestedBy($pos.nodeBefore, "insert");
		const who = others.every(Boolean) ? (others[0] ?? behind) : behind;
		tr.setNodeAttribute(pos, "suggest", who ? { insert: who } : null);
		return;
	}
	if (
		line.content.size > 0 &&
		$pos.nodeBefore === before.node &&
		emptied(before.node, before.pos)
	) {
		// Two lines where the first is empty: the second is the one that was here.
		const { suggest } = before.node.attrs;
		tr.setNodeAttribute(pos, "suggest", suggest ?? null);
		tr.delete(before.pos, pos);
		replaced?.(before.pos, pos);
		return;
	}
	tr.delete(before.pos + 1 + before.node.content.size, pos + 1);
}

/** Decide on suggestions; every step is added to `tr`. */
function settle(tr: Transform, decide: Decide): void {
	const { doc } = tr;
	const { marks } = doc.type.schema;
	const parts: (() => void)[] = [];
	const lines: (() => void)[] = [];
	const verdicts = (node: DocNode, pos: number, to: number) =>
		KINDS.flatMap((kind) => {
			const who = suggestedBy(node, kind);
			return who ? [{ kind, verdict: decide(kind, who, pos, to) }] : [];
		});
	// Whole parts go first: one of them may stand between two lines that join.
	let moved = tr.mapping.slice(0);
	const now = (pos: number) => moved.map(pos);
	const emptied = (node: DocNode, at: number) => {
		const pos = moved.invert().map(at);
		let empty = true;
		node.forEach((child, offset) => {
			const from = pos + 1 + offset;
			empty &&= verdicts(child, from, from + child.nodeSize).some(
				({ verdict }) => verdict === "drop",
			);
		});
		return empty;
	};
	let gone = { from: -1, to: -1 };
	doc.descendants((node, pos) => {
		if (!hasSuggestions(node)) return false;
		const line = node.isTextblock;
		const to = line ? pos + 1 : pos + node.nodeSize;
		const found = verdicts(node, pos, to);
		const kept = found.flatMap(({ kind, verdict }) =>
			verdict === "keep" ? [kind] : [],
		);
		const drop = found.some(({ verdict }) => verdict === "drop");
		if (!drop && !kept.length) return true;
		if (node.isInline)
			lines.push(() => {
				const from = now(pos);
				const end = from + node.nodeSize;
				if (from > gone.from && from < gone.to) return;
				if (drop) tr.delete(from, end);
				else
					for (const kind of kept)
						tr.removeMark(from, end, marks[MARKS[kind]]!);
			});
		else if (!drop)
			lines.push(() =>
				tr.setNodeAttribute(
					now(pos),
					"suggest",
					without(blockOf(tr.doc.nodeAt(now(pos))!), kept),
				),
			);
		else if (line)
			lines.push(() =>
				joinLine(
					tr,
					now(pos),
					// An added line that goes: the text keeps the style it had.
					found.some((one) => one.kind === "insert" && one.verdict === "drop")
						? emptied
						: () => false,
					(from, end) => (gone = { from, to: end }),
				),
			);
		else parts.push(() => removeBlock(tr, pos));
		return line || !drop;
	});
	const before = tr.steps.length;
	for (const step of parts.reverse()) step();
	moved = tr.mapping.slice(before);
	for (const step of lines.reverse()) step();
}

const refuse =
	(those: (who: Suggester) => boolean): Decide =>
	(kind, who) =>
		those(who) ? (kind === "insert" ? "drop" : "keep") : "leave";

const clean = new WeakMap<DocNode, DocNode>();
/** The document's text: every open suggestion refused. */
export function withoutSuggestions(doc: DocNode): DocNode {
	if (!hasSuggestions(doc)) return doc;
	let text = clean.get(doc);
	if (!text) {
		const tr = new Transform(doc);
		settle(
			tr,
			refuse(() => true),
		);
		clean.set(doc, (text = tr.doc));
	}
	return text;
}

/** The document with one person's open suggestions refused. */
export function withoutThoseOf(doc: DocNode, by: string): DocNode {
	const tr = new Transform(doc);
	settle(
		tr,
		refuse((who) => who.by === by),
	);
	return tr.doc;
}

/** One change a person suggests, as it is accepted or refused. */
export interface Suggestion extends Suggester {
	from: number;
	to: number;
	/** What it adds and removes, for people to read. */
	added: string;
	removed: string;
}

/** Every open suggestion, in the document's order. */
export function suggestionsIn(doc: DocNode): Suggestion[] {
	const list: Suggestion[] = [];
	// Where the line before the current one ended.
	let end = -1;
	const add = (
		who: Suggester,
		kind: SuggestionKind,
		from: number,
		to: number,
		text: string,
	) => {
		let last = list.findLast(({ by }) => by === who.by);
		if (!last || (last.to !== from && last.from !== from)) {
			last = { ...who, from, to, added: "", removed: "" };
			list.push(last);
		}
		last.to = Math.max(last.to, to);
		last[kind === "insert" ? "added" : "removed"] += text;
	};
	doc.descendants((node, pos) => {
		if (node.isInline || !hasSuggestions(node)) {
			if (!node.isInline)
				end = node.isTextblock ? pos + 1 + node.content.size : -1;
			return false;
		}
		const whole = isWhole(node);
		if (!node.isTextblock && !whole) return true;
		for (const kind of KINDS) {
			const who = suggestedBy(node, kind);
			if (!who) continue;
			const last = list.findLast(({ by }) => by === who.by);
			// The break goes with what this person changed right before it.
			if (last && !whole && last.to === end) last.to = pos;
			add(
				who,
				kind,
				pos,
				whole ? pos + node.nodeSize : pos + 1,
				whole ? `[${node.type.name}]` : "\n",
			);
		}
		if (whole && KINDS.some((kind) => suggestedBy(node, kind))) {
			end = -1;
			return false;
		}
		if (!node.isTextblock) return true;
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
					);
			}
		});
		end = pos + 1 + node.content.size;
		return false;
	});
	return list;
}

type Place = Pick<Suggestion, "by" | "from" | "to">;
const chosen =
	(accept: boolean, list?: readonly Place[]): Decide =>
	(kind, who, from, to) =>
		!list ||
		list.some(
			(item) => item.by === who.by && item.from <= from && item.to >= to,
		)
			? (kind === "insert") === accept
				? "keep"
				: "drop"
			: "leave";

/** Accept or refuse these suggestions, or all of them. */
export function decideSuggestions(
	tr: Transaction,
	accept: boolean,
	list?: readonly Place[],
): Transaction {
	settle(tr, chosen(accept, list));
	return tr;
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
		return !whole;
	});
}

/** A suggestion of this person right next to `pos`: a new one there joins it. */
function continued(doc: DocNode, pos: number, me: Suggester): Suggester {
	const { nodeBefore, nodeAfter, parent } = doc.resolve(pos);
	for (const node of [nodeBefore, nodeAfter, parent])
		for (const kind of KINDS) {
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
