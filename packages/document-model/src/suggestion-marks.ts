import {
	type Attrs,
	Mark,
	type Node as DocNode,
	type Schema,
} from "@tiptap/pm/model";
import { Transform } from "@tiptap/pm/transform";
import { type ListPlace, putInPlace } from "./list-places";

/**
 * Suggested changes in a document.
 *
 * A suggestion lives in the document itself: words someone added carry the
 * `suggestInsert` mark, words they want gone `suggestDelete`. A line or a whole
 * block has no letters to mark, so it says it in its `suggest` attribute:
 * - on a line of text it is about the break before that line. An added line is
 *   joined to the one before when refused, a deleted one when accepted;
 * - on a table, its row or cell, a picture or another whole part it is about
 *   that part. A column is the cells that say the same.
 *
 * Other formatting is there already; `suggestFormat`, or `format` in a line's
 * attribute, holds how it `was`. A line also holds where it was in a list.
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
export type SuggestionKind = "insert" | "delete" | "format";
/** How a line was before someone suggested other formatting for it. */
export interface LineFormat {
	type: string;
	attrs: Attrs;
	/** Where it was in lists, when that is another place now. */
	list?: ListPlace;
}
export type BlockSuggestions = Partial<
	Record<"insert" | "delete", Suggester>
> & { format?: Suggester & { was: LineFormat } };

export const MARKS = {
	insert: "suggestInsert",
	delete: "suggestDelete",
	format: "suggestFormat",
} as const;
export const KINDS = ["insert", "delete", "format"] as const;
const NAMES: ReadonlySet<string> = new Set(Object.values(MARKS));
/** The marks of words that are their formatting, not what is suggested. */
export const plainMarks = (marks: readonly Mark[]) =>
	marks.filter(({ type }) => !NAMES.has(type.name));
/** As it is kept in the mark: text, so two alike are one. */
export const marksText = (marks: readonly Mark[]) => JSON.stringify(marks);
export const isCell = (node: DocNode) =>
	/^(tableCell|tableHeader)$/.test(node.type.name);
/** Parts that are added and removed as one, whatever is in them. */
export const isWhole = (node: DocNode) =>
	node.isBlock &&
	(node.isAtom || /^(table|tableRow|details)$/.test(node.type.name));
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

export const markOf = (node: DocNode, kind: SuggestionKind): Mark | undefined =>
	node.marks.find(({ type }) => type.name === MARKS[kind]);
export const blockOf = (node: DocNode): BlockSuggestions | null =>
	(node.attrs.suggest as BlockSuggestions | null | undefined) ?? null;
export const suggestedBy = (node: DocNode, kind: SuggestionKind) =>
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
			(doc.isInline
				? KINDS.some((kind) => markOf(doc, kind))
				: !!blockOf(doc)) || doc.children.some(hasSuggestions);
		known.set(doc, found);
	}
	return found;
}

/** What becomes of one marked part: it stays as text, goes, or stays open. */
type Verdict = "keep" | "drop" | "leave";
export type Decide = (
	kind: SuggestionKind,
	who: Suggester,
	from: number,
	to: number,
) => Verdict;

export const without = (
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
export function lineBefore(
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
export function removeBlock(tr: Transform, pos: number): void {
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
export function joinLine(
	tr: Transform,
	pos: number,
	/** Whether everything in a line is about to go. */
	emptied: (node: DocNode, pos: number) => boolean,
	/** Told when an empty line before gave its place to this one. */
	replaced?: (from: number, to: number) => void,
): void {
	const line = tr.doc.nodeAt(pos)!;
	const before = lineBefore(tr.doc, pos);
	// What is suggested about its formatting stays with the line.
	const { format } = blockOf(line) ?? {};
	const styled = (suggest: BlockSuggestions): BlockSuggestions | null => {
		const all = format ? { ...suggest, format } : suggest;
		return Object.keys(all).length ? all : null;
	};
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
		tr.setNodeAttribute(pos, "suggest", styled(who ? { insert: who } : {}));
		return;
	}
	if (
		line.content.size > 0 &&
		$pos.nodeBefore === before.node &&
		emptied(before.node, before.pos)
	) {
		// Two lines where the first is empty: the second is the one that was here.
		const suggest = without(blockOf(before.node), ["format"]);
		tr.setNodeAttribute(pos, "suggest", styled(suggest ?? {}));
		tr.delete(before.pos, pos);
		replaced?.(before.pos, pos);
		return;
	}
	// Code has no formatted words.
	if (!before.node.type.validContent(line.content))
		formatAs(tr, pos + 1, pos + 1 + line.content.size, []);
	tr.delete(before.pos + 1 + before.node.content.size, pos + 1);
}

/** The formatting words had before someone suggested another. */
export function wasMarks(node: DocNode): Mark[] {
	const { was } = markOf(node, "format")!.attrs as { was: string };
	return (JSON.parse(was) as unknown[]).map((mark) =>
		Mark.fromJSON(node.type.schema, mark),
	);
}

/** Give the words between two places exactly this formatting. */
export function formatAs(
	tr: Transform,
	from: number,
	to: number,
	marks: readonly Mark[],
): void {
	const now = new Set<Mark>();
	tr.doc.nodesBetween(from, to, (node) => {
		if (node.isInline) for (const mark of plainMarks(node.marks)) now.add(mark);
	});
	for (const mark of now)
		if (!mark.isInSet(marks)) tr.removeMark(from, to, mark);
	for (const mark of marks) tr.addMark(from, to, mark);
}

/** Decide on suggestions; every step is added to `tr`. */
export function settle(tr: Transform, decide: Decide): void {
	const { doc } = tr;
	const { marks } = doc.type.schema;
	const parts: (() => void)[] = [];
	const added: (() => void)[] = [];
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
				({ kind, verdict }) => kind !== "format" && verdict === "drop",
			);
		});
		return empty;
	};
	let gone = { from: -1, to: -1 };
	let moves = false;
	doc.descendants((node, pos) => {
		if (!hasSuggestions(node)) return false;
		const line = node.isTextblock;
		const to = line ? pos + 1 : pos + node.nodeSize;
		const found = verdicts(node, pos, to);
		const kept = found.flatMap(({ kind, verdict }) =>
			verdict === "keep" ? [kind] : [],
		);
		const drop = found.some(
			({ kind, verdict }) => kind !== "format" && verdict === "drop",
		);
		const restyle = found.some(
			({ kind, verdict }) => kind === "format" && verdict === "drop",
		);
		if (restyle) kept.push("format");
		const keep = () => {
			const at = now(pos);
			// The last cell of a row takes the row with it.
			if (!line && moved.mapResult(pos).deletedAfter) return;
			const suggest = without(blockOf(tr.doc.nodeAt(at)!), kept);
			const format = restyle ? blockOf(node)?.format : undefined;
			const was = format?.was;
			if (was?.list) {
				// Its place in a list is settled last, when all other lines are.
				moves = true;
				tr.setNodeAttribute(at, "suggest", { ...suggest, back: format });
			} else if (was)
				tr.setNodeMarkup(at, doc.type.schema.nodes[was.type], {
					...was.attrs,
					suggest,
				});
			else tr.setNodeAttribute(at, "suggest", suggest);
		};
		if (!drop && !kept.length) return true;
		if (node.isInline)
			lines.push(() => {
				const from = now(pos);
				const end = from + node.nodeSize;
				if (from > gone.from && from < gone.to) return;
				if (drop) return tr.delete(from, end);
				if (restyle) formatAs(tr, from, end, wasMarks(node));
				for (const kind of kept) tr.removeMark(from, end, marks[MARKS[kind]]!);
			});
		// Before the lines, which look at whether the part before them is open.
		else if (!drop) (line ? lines : added).push(keep);
		else if (line) {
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
			// The list is worked off from its end: this comes first.
			if (kept.includes("format")) lines.push(keep);
		} else parts.push(() => removeBlock(tr, pos));
		return line || !drop;
	});
	const before = tr.steps.length;
	for (const step of parts.reverse()) step();
	moved = tr.mapping.slice(before);
	for (const step of [...added, ...lines.reverse()]) step();
	while (moves) {
		const line = lineToMove(tr.doc);
		if (!line) break;
		const { back, ...rest } = line.node.attrs.suggest as BackSuggestions;
		const { type, attrs, list } = back.was;
		const style = (pos: number) =>
			tr.setNodeMarkup(pos, doc.type.schema.nodes[type], {
				...attrs,
				suggest: Object.keys(rest).length ? rest : null,
			});
		// A heading is never in a list: it becomes a line before it goes there.
		if (type === "paragraph") style(line.pos);
		const place = putInPlace(tr, line.pos, list!);
		if (type !== "paragraph") style(place);
	}
}

type BackSuggestions = BlockSuggestions & {
	back: NonNullable<BlockSuggestions["format"]>;
};
function lineToMove(doc: DocNode) {
	let found: { node: DocNode; pos: number } | undefined;
	doc.descendants((node, pos) => {
		if (found || !hasSuggestions(node)) return false;
		if ((blockOf(node) as BackSuggestions | null)?.back) found = { node, pos };
		return !found;
	});
	return found;
}

export const refuse =
	(those: (who: Suggester) => boolean): Decide =>
	(kind, who) =>
		those(who) ? (kind === "delete" ? "keep" : "drop") : "leave";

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

/** How often each person's suggestion starts a new line. */
function addedLines(doc: DocNode): Map<string, number> {
	const found = new Map<string, number>();
	const look = (node: DocNode) => {
		if (!hasSuggestions(node)) return;
		const who = node.isTextblock && blockOf(node)?.insert;
		if (who) found.set(lineKey(who), (found.get(lineKey(who)) ?? 0) + 1);
		node.forEach(look);
	};
	look(doc);
	return found;
}
const lineKey = ({ by, at }: Suggester) => `${by} ${at}`;

/**
 * Both copies with the lines joined again that only one of them suggests to
 * split. Compared line by line, the words behind a split would otherwise seem
 * to have been deleted and written anew.
 */
export function withoutNewLines(
	before: DocNode,
	after: DocNode,
): [Transform, Transform] | null {
	const [a, b] = [addedLines(before), addedLines(after)];
	const changed = new Set(
		[...a.keys(), ...b.keys()].filter((key) => a.get(key) !== b.get(key)),
	);
	if (!changed.size) return null;
	const joined = (doc: DocNode) => {
		const tr = new Transform(doc);
		settle(tr, (kind, who, from) =>
			kind === "insert" &&
			changed.has(lineKey(who)) &&
			doc.nodeAt(from)?.isTextblock
				? "drop"
				: "leave",
		);
		return tr;
	};
	return [joined(before), joined(after)];
}
