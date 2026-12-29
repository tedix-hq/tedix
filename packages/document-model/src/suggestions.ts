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
import { editsBetween, stepsBetween } from "./steps";
import {
	blockOf,
	type Decide,
	hasSuggestions,
	isWhole,
	joinLine,
	KINDS,
	lineBefore,
	markOf,
	MARKS,
	refuse,
	removeBlock,
	settle,
	suggestedBy,
	type Suggester,
	type SuggestionKind,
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
	for (const step of editsBetween(before, after)) {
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
		who.by === person.by ? (kind === "insert" ? "keep" : "drop") : "leave",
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
