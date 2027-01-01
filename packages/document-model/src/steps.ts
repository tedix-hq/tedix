import { hunks } from "@tedix/api-contract/utils/output-merge-diff";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { Fragment, Mark, type Node as DocNode, Slice } from "@tiptap/pm/model";
import {
	EditorState,
	Plugin,
	PluginKey,
	TextSelection,
	type Transaction,
} from "@tiptap/pm/state";
import {
	type Mappable,
	type Mapping,
	ReplaceStep,
	type Step,
	Transform,
} from "@tiptap/pm/transform";
import { collab, receiveTransaction, sendableSteps } from "prosemirror-collab";
import { withoutNewLines } from "./suggestion-marks";

/**
 * Several people editing one document at once, on ProseMirror's own
 * collaboration module.
 *
 * Every edit is a list of steps, such as "insert `a` at 14". The workspace's
 * room puts all steps in one order. A tab shows its own steps at once; when
 * someone else's arrive first, `prosemirror-collab` takes the unsent ones
 * back, applies the others, and puts the unsent ones behind them at the place
 * they moved to. Nobody is asked to choose.
 *
 * Two rules are added here:
 * - Text continuing what a person is writing stays with it when someone else
 *   writes at the same place, so two sentences stay two sentences.
 * - Text written into a part that someone else removes at the same moment is
 *   put back where that part was.
 *
 * The room uses the same code to take in a file saved outside it.
 */

/** The marks of suggested changes. */
const SUGGESTED = new Set(["suggestInsert", "suggestDelete", "suggestFormat"]);
const ME = "me";
const THEM = "them";

interface StepInfo {
	/** Names the step for good, so one sent twice is applied once. */
	key: string;
	/** It continues this person's own text. */
	own: boolean;
}
interface LostText {
	/** How many changes the position already accounts for. */
	at: number;
	pos: number;
	text: string;
	/** Whose suggestion it is, when it is one. */
	mark?: Mark;
}

const info = new WeakMap<Step, StepInfo>();
let dropped: LostText[] = [];

export const stepKey = (step: Step): string | undefined => info.get(step)?.key;

const insertedText = (step: Step): string =>
	step instanceof ReplaceStep
		? step.slice.content.textBetween(0, step.slice.content.size, "\n")
		: "";

/** The suggestion that all text of a step is part of. */
const suggestionOf = (step: Step): Mark | undefined => {
	let mark: Mark | undefined;
	let plain = false;
	if (step instanceof ReplaceStep)
		step.slice.content.descendants((node) => {
			if (!node.isText) return;
			const own = node.marks.find(({ type }) => type.name === "suggestInsert");
			mark ??= own;
			plain ||= !own;
		});
	return plain ? undefined : mark;
};

/** Keep what is known about a step through every move behind other steps. */
export function nameStep(step: Step, about: StepInfo): Step {
	info.set(step, about);
	const { map, apply } = step;
	const insertion =
		step instanceof ReplaceStep && step.from === step.to ? step : undefined;
	const drop = (at: number, pos: number) => {
		const text = insertedText(step);
		if (text) dropped.push({ at, pos, text, mark: suggestionOf(step) });
		return null;
	};
	step.map = (mapping: Mappable) => {
		const at = (mapping as Mapping).to;
		if (insertion) {
			const { pos, deletedAcross } = mapping.mapResult(
				insertion.from,
				about.own ? -1 : 1,
			);
			return deletedAcross
				? drop(at, pos)
				: nameStep(new ReplaceStep(pos, pos, insertion.slice), about);
		}
		const moved = map.call(step, mapping);
		if (moved) return nameStep(moved, about);
		return step instanceof ReplaceStep
			? drop(at, mapping.map(step.from, -1))
			: null;
	};
	step.apply = (doc) => {
		const result = apply.call(step, doc);
		if (result.failed && step instanceof ReplaceStep) drop(-1, step.from);
		return result;
	};
	return step;
}

const ownText = new PluginKey<number | null>("own-text");
const received = "docStepsReceived";

export const isReceived = (tr: Transaction): boolean => !!tr.getMeta(received);

/**
 * What a document needs to be edited together: the collaboration module, and
 * where the text this person is writing ends.
 */
export function sharedEditing(seed?: {
	base: DocNode;
	shown: DocNode;
	unsent?: readonly { step: Step; key: string }[];
}): Plugin[] {
	const prefix = crypto.randomUUID().slice(0, 13);
	let count = 0;
	const collaboration = collab({ clientID: ME });
	const plugins = [
		collaboration,
		new Plugin<number | null>({
			key: ownText,
			state: {
				init: () => null,
				apply(tr, end) {
					if (isReceived(tr))
						return end === null ? null : tr.mapping.map(end, -1);
					if (!tr.docChanged)
						return tr.selectionSet && tr.selection.head !== end ? null : end;
					let inserted = false;
					for (const step of tr.steps) {
						// Typing over a selection starts this person's text as well.
						inserted = step instanceof ReplaceStep && step.slice.size > 0;
						if (!info.has(step))
							nameStep(step, {
								key: `${prefix}:${count++}`,
								own: inserted && (step as ReplaceStep).from === end,
							});
						if (end !== null) end = step.getMap().map(end);
					}
					return inserted && tr.selection.empty ? tr.selection.head : null;
				},
			},
		}),
	];
	if (seed && (seed.unsent?.length || !seed.base.eq(seed.shown))) {
		// Seed unsent steps without rolling back the visible editor. Even a
		// quiet rollback would map its Undo ranges through a deletion.
		let state = EditorState.create({ doc: seed.base, plugins });
		if (seed.unsent?.length)
			state = state.apply(restoreSteps(state, seed.unsent));
		const { tr } = state;
		for (const step of stepsBetween(tr.doc, seed.shown)) tr.step(step);
		state = state.apply(tr);
		const initial = collaboration.getState(state);
		return [
			new Plugin({
				...collaboration.spec,
				state: { ...collaboration.spec.state!, init: () => initial },
			}),
			plugins[1]!,
		];
	}
	return plugins;
}

/** The steps of this tab the room has not confirmed, oldest first. */
export const unsentSteps = (state: EditorState): readonly Step[] =>
	sendableSteps(state)?.steps ?? [];

/** Make steps again that were not confirmed when the document was last open. */
function restoreSteps(
	{ tr }: EditorState,
	steps: readonly { step: Step; key: string }[],
): Transaction {
	let end = -1;
	for (const { step, key } of steps) {
		const text = step instanceof ReplaceStep && step.slice.size > 0;
		nameStep(step, { key, own: text && step.from === end });
		end = text ? step.from + step.slice.size : -1;
		tr.step(step);
	}
	return tr;
}

interface PutBack {
	pos: number;
	text: string;
	mark?: Mark;
	mine: boolean;
}

/**
 * Take in steps the room put in order. `keys` name them, so this tab's own
 * come back as confirmed. The second transaction, when there is one, puts
 * back text that one side wrote while the other removed the part around it.
 */
export function receiveSteps(
	state: EditorState,
	steps: readonly Step[],
	keys: readonly string[],
): { tr: Transaction; putBack?: (state: EditorState) => Transaction } {
	const unsent = unsentSteps(state);
	let ours = 0;
	while (
		ours < keys.length &&
		ours < unsent.length &&
		keys[ours] === stepKey(unsent[ours]!)
	)
		ours++;
	const theirs = steps.slice(ours);
	const held = unsent.length - ours;
	dropped = [];
	const tr = receiveTransaction(
		state,
		steps,
		keys.map((_, index) => (index < ours ? ME : THEM)),
		{ mapSelectionBackward: true },
	).setMeta(received, true);
	const { selection } = state;
	if (selection instanceof TextSelection && !selection.empty) {
		// A selection stays on the words selected: what someone else writes at
		// its edge must not go when this person types over it.
		const from = tr.mapping.map(selection.from, 1);
		const to = Math.max(from, tr.mapping.map(selection.to, -1));
		const back = selection.head < selection.anchor;
		tr.setSelection(
			TextSelection.between(
				tr.doc.resolve(back ? to : from),
				tr.doc.resolve(back ? from : to),
			),
		);
	}
	const lost: PutBack[] = [];
	if (theirs.length > 0 && held > 0) {
		const { mapping } = tr;
		for (const { at, pos, text, mark } of dropped)
			lost.push({
				pos: at < 0 ? pos : mapping.slice(at).map(pos),
				text,
				mark,
				mine: true,
			});
		// Their text inside something this tab removed before it knew of it.
		const settled = held + theirs.length;
		theirs.forEach((step, index) => {
			const text = insertedText(step);
			if (!text || !(step instanceof ReplaceStep)) return;
			const theirRest = mapping.slice(held + index + 1, settled);
			const from = theirRest.map(step.from + step.slice.openStart, 1);
			const to = theirRest.map(
				step.from + step.slice.size - step.slice.openEnd,
				-1,
			);
			if (to <= from) return; // They took it out again themselves.
			const mine = mapping.slice(settled);
			if (mine.map(to, -1) <= mine.map(from, 1))
				lost.push({
					pos: mine.map(from, -1),
					text,
					mark: suggestionOf(step),
					mine: false,
				});
		});
	}
	dropped = [];
	const parts: PutBack[] = [];
	for (const item of lost) {
		const last = parts.at(-1);
		if (
			last?.pos === item.pos &&
			last.mine === item.mine &&
			last.mark?.attrs.by === item.mark?.attrs.by
		)
			last.text += item.text;
		else parts.push({ ...item });
	}
	const back = parts.filter((part) => part.text.trim());
	return back.length ? { tr, putBack: (now) => putBack(now, back) } : { tr };
}

function putBack(state: EditorState, parts: PutBack[]): Transaction {
	const { tr, schema } = state;
	const before = tr.steps.length;
	for (const { pos, text, mark, mine } of parts) {
		const at = tr.mapping
			.slice(before)
			.map(Math.min(pos, state.doc.content.size));
		const $at = tr.doc.resolve(at);
		const follows = mine && tr.selection.empty && tr.selection.head === at;
		let end = at + text.length;
		if (
			$at.parent.inlineContent &&
			(!text.includes("\n") || !schema.nodes.paragraph)
		)
			if (mark) tr.insert(at, schema.text(text, [mark]));
			else tr.insertText(text, at);
		else {
			const place = $at.depth ? $at.after(1) : at;
			const lines = text
				.split("\n")
				.filter(Boolean)
				.map((line) =>
					schema.nodes.paragraph!.create(
						mark && { suggest: { insert: mark.attrs } },
						schema.text(line, mark && [mark]),
					),
				);
			tr.insert(place, lines);
			end = place + lines.reduce((size, line) => size + line.nodeSize, 0) - 1;
		}
		if (follows) tr.setSelection(TextSelection.create(tr.doc, end));
	}
	return tr.setMeta("addToHistory", false);
}

/**
 * What two people made of the copy `base`, when they did not share their edits
 * one by one: the saved copy, with this person's changes behind it.
 */
export function mergeDocs(
	base: DocNode,
	mine: DocNode,
	saved: DocNode,
): DocNode {
	let state = EditorState.create({ doc: base, plugins: sharedEditing() });
	const { tr: edits } = state;
	for (const step of stepsBetween(base, mine)) edits.step(step);
	state = state.apply(edits);
	const steps = stepsBetween(base, saved);
	const { tr, putBack } = receiveSteps(
		state,
		steps,
		steps.map((_, index) => `saved:${index}`),
	);
	state = state.apply(tr);
	return putBack ? state.apply(putBack(state)).doc : state.doc;
}

/** The steps that turn one copy of a document into another, as small as they come. */
export function stepsBetween(before: DocNode, after: DocNode): Step[] {
	try {
		const joined = withoutNewLines(before, after);
		if (joined) {
			const [from, to] = joined;
			const steps = [
				...from.steps,
				...editsBetween(from.doc, to.doc),
				...to.steps
					.map((step, index) => step.invert(to.docs[index]!))
					.reverse(),
			];
			const tr = new Transform(before);
			for (const step of steps) tr.step(step);
			if (tr.doc.eq(after)) return steps;
		}
	} catch {
		// As below, without knowing which lines were split.
	}
	return editsBetween(before, after);
}

/**
 * The same, from the end of the document to its start. With `readable`, words
 * that become others are replaced whole, and those next to each other together,
 * as a person reads the change.
 */
export function editsBetween(
	before: DocNode,
	after: DocNode,
	readable = false,
): Step[] {
	const tr = new Transform(before);
	try {
		if (before.inlineContent) changeText(tr, before, after, 0, readable);
		else changeChildren(tr, before, after, 0, readable);
		if (tr.doc.eq(after)) return tr.steps;
	} catch {
		// A change these small steps cannot express: replace the content.
	}
	return new Transform(before).replaceWith(
		0,
		before.content.size,
		after.content,
	).steps;
}

/** Change the children of the node whose content starts at `start`, last first. */
function changeChildren(
	tr: Transform,
	before: DocNode,
	after: DocNode,
	start: number,
	readable: boolean,
): void {
	const origins = pairChildren(before, after);
	const starts: number[] = [];
	before.forEach((_, offset) => void starts.push(start + offset));
	let end = start + before.content.size;
	let last = before.childCount - 1;
	const removeAfter = (index: number) => {
		for (; last > index; last--) {
			tr.delete(starts[last]!, end);
			end = starts[last]!;
		}
	};
	for (let index = after.childCount - 1; index >= 0; index--) {
		const next = after.child(index);
		const origin = origins[index]!;
		if (origin < 0) {
			tr.insert(end, next);
			continue;
		}
		removeAfter(origin);
		const node = before.child(origin);
		const pos = starts[origin]!;
		end = pos;
		last = origin - 1;
		if (!node.eq(next)) changeNode(tr, node, next, pos, readable);
	}
	removeAfter(-1);
}

function changeNode(
	tr: Transform,
	node: DocNode,
	next: DocNode,
	pos: number,
	readable: boolean,
) {
	const alike =
		node.type === next.type || (node.isTextblock && next.isTextblock);
	if (!alike || node.isLeaf) {
		tr.replaceWith(pos, pos + node.nodeSize, next);
		return;
	}
	if (node.isTextblock) changeText(tr, node, next, pos + 1, readable);
	else changeChildren(tr, node, next, pos + 1, readable);
	if (node.sameMarkup(next)) return;
	const { suggest } = next.attrs;
	// Deciding on a suggestion leaves the line itself alone.
	if (node.hasMarkup(next.type, { ...next.attrs, suggest: node.attrs.suggest }))
		tr.setNodeAttribute(pos, "suggest", suggest);
	else tr.setNodeMarkup(pos, next.type, next.attrs, next.marks);
}

/** A textblock as words, spaces and other inline parts, with their formatting. */
function words(node: DocNode): { key: JsonValue; from: number; to: number }[] {
	const parts: ReturnType<typeof words> = [];
	const runs: { text: string; marks: readonly Mark[]; from: number }[] = [];
	node.forEach((child, offset) => {
		// Suggestions are compared on their own, see `changeSuggestions`.
		const marks = child.marks.filter(({ type }) => !SUGGESTED.has(type.name));
		const last = runs.at(-1);
		if (!child.isText) runs.push({ text: "", marks, from: offset });
		else if (
			last?.text &&
			last.from + last.text.length === offset &&
			Mark.sameSet(last.marks, marks)
		)
			last.text += child.text;
		else runs.push({ text: child.text!, marks, from: offset });
	});
	for (const { text, marks, from } of runs) {
		if (!text) {
			const child = node.nodeAt(from)!;
			parts.push({
				key: child.mark(marks).toJSON() as JsonValue,
				from,
				to: from + child.nodeSize,
			});
			continue;
		}
		const format = marks.map((mark) => mark.toJSON()) as JsonValue;
		for (const word of text.matchAll(/\s+|\S+/g))
			parts.push({
				key: [word[0], format],
				from: from + word.index,
				to: from + word.index + word[0].length,
			});
	}
	return parts;
}

/** Inline content without what is suggested about it. */
function unsuggested(content: Fragment): Fragment {
	const nodes: DocNode[] = [];
	content.forEach((child) => {
		nodes.push(
			child.mark(child.marks.filter(({ type }) => !SUGGESTED.has(type.name))),
		);
	});
	return Fragment.fromArray(nodes);
}

/** Where two pieces of a line differ, or null when they read the same. */
function difference(before: Fragment, after: Fragment) {
	const [a, b] = [unsuggested(before), unsuggested(after)];
	const start = a.findDiffStart(b);
	const ends = a.findDiffEnd(b);
	if (start === null || !ends) return null;
	const overlap = Math.max(0, start - Math.min(ends.a, ends.b));
	return { start, a: ends.a + overlap, b: ends.b + overlap };
}

function changeText(
	tr: Transform,
	node: DocNode,
	next: DocNode,
	at: number,
	readable: boolean,
) {
	const replace = (from: number, to: number, start: number, end: number) => {
		// Only the letters that differ: text added to a word is an addition, so
		// a caret at the end of that word stays there.
		const found = difference(
			node.content.cut(from, to),
			next.content.cut(start, end),
		);
		if (!found) return;
		if (readable && found.start !== found.a && found.start !== found.b) {
			tr.replace(
				at + from,
				at + to,
				new Slice(next.content.cut(start, end), 0, 0),
			);
			return;
		}
		tr.replace(
			at + from + found.start,
			at + from + found.a,
			new Slice(next.content.cut(start + found.start, start + found.b), 0, 0),
		);
	};
	const whole = difference(node.content, next.content);
	if (whole && (whole.start === whole.a || whole.start === whole.b))
		// Something was only added, or only removed, at one place.
		replace(0, node.content.size, 0, next.content.size);
	else if (whole) {
		const a = words(node);
		const b = words(next);
		const place = (parts: typeof a, index: number, size: number) =>
			parts[index]?.from ?? size;
		const changes = hunks(
			a.map(({ key }) => key),
			b.map(({ key }) => key),
		) ?? [{ start: 0, end: a.length, items: b.map(({ key }) => key) }];
		let shift = 0;
		const edits = changes.map(({ start, end, items }) => {
			const from = start + shift;
			shift += items.length - (end - start);
			return [
				place(a, start, node.content.size),
				place(a, end, node.content.size),
				place(b, from, next.content.size),
				place(b, from + items.length, next.content.size),
			] as [from: number, to: number, start: number, end: number];
		});
		const joined: typeof edits = [];
		for (const edit of edits) {
			const last = joined.at(-1);
			// Changed words with only a space between them read as one phrase.
			if (
				readable &&
				last &&
				/^\s+$/.test(node.textBetween(last[1], edit[0], "", "\ufffc"))
			) {
				last[1] = edit[1];
				last[3] = edit[3];
			} else joined.push(edit);
		}
		for (const edit of joined.reverse()) replace(...edit);
	}
	changeSuggestions(tr, next, at);
}

/**
 * Suggest, or no longer suggest, words that stay. Written as a change of the
 * mark alone, it says nothing about the words: someone may delete them at the
 * same moment.
 */
function changeSuggestions(tr: Transform, next: DocNode, at: number) {
	next.forEach((child, offset) => {
		const from = at + offset;
		const to = from + child.nodeSize;
		for (const name of SUGGESTED) {
			const mark = child.marks.find(({ type }) => type.name === name);
			if (mark) tr.addMark(from, to, mark);
			else tr.removeMark(from, to, next.type.schema.marks[name]);
		}
	});
}

/**
 * For each child of `after`, the child of `before` it was: equal ones first,
 * then the changed ones between them in order. -1 is a new one.
 */
function pairChildren(before: DocNode, after: DocNode): number[] {
	const origins = Array.from({ length: after.childCount }, () => -1);
	let start = 0;
	let endA = before.childCount;
	let endB = after.childCount;
	while (
		start < endA &&
		start < endB &&
		before.child(start).eq(after.child(start))
	)
		origins[start] = start++;
	while (
		endA > start &&
		endB > start &&
		before.child(endA - 1).eq(after.child(endB - 1))
	)
		origins[--endB] = --endA;
	const list = (node: DocNode, end: number) =>
		Array.from(
			{ length: end - start },
			(_, index) => node.child(start + index).toJSON() as JsonValue,
		);
	const changes = hunks(list(before, endA), list(after, endB)) ?? [
		{ start: 0, end: endA - start, items: list(after, endB) },
	];
	let a = start;
	let b = start;
	for (const change of [
		...changes,
		{ start: endA - start, end: endA - start, items: [] },
	]) {
		while (a < start + change.start) origins[b++] = a++;
		change.items.forEach((_, index) => {
			if (a + index < start + change.end) origins[b + index] = a + index;
		});
		b += change.items.length;
		a = start + change.end;
	}
	return origins;
}

/**
 * How much `file` adds to a copy in one place, or null when some of the
 * copy's own text is not in it.
 */
export const added = (copy: DocNode, file: DocNode): number | null =>
	addition(copy, file)?.size ?? null;

/** The same, with where in the copy it is. */
export function addition(
	copy: DocNode,
	file: DocNode,
): { at: number; size: number } | null {
	const start = copy.content.findDiffStart(file.content);
	const end = copy.content.findDiffEnd(file.content);
	if (start === null || !end) return { at: 0, size: 0 };
	const overlap = Math.max(0, start - Math.min(end.a, end.b));
	return end.a + overlap > start
		? null
		: { at: start, size: end.b + overlap - start };
}
