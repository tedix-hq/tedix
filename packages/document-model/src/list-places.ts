import type { Attrs, Node as DocNode, Slice } from "@tiptap/pm/model";
import { ReplaceAroundStep, type Transform } from "@tiptap/pm/transform";

/**
 * Where a line stands in lists, so that one line can be put back where it was
 * whatever became of the lines around it.
 */
interface ListLevel {
	list: string;
	attrs: Attrs;
	/** Of the item it is in, such as whether that is ticked. */
	item: Attrs;
	/** Whether it goes on in an item, begins the next one, or begins a list. */
	starts: 0 | 1 | 2;
}
/** From the outermost list inwards; empty outside of lists. */
export type ListPlace = readonly ListLevel[];

const isList = (node: DocNode) =>
	/^(bulletList|orderedList|taskList)$/.test(node.type.name);

interface Unit {
	node: DocNode;
	pos: number;
	place: ListPlace;
	/** It was put back here just now: the lists beside it become one with it. */
	back?: boolean;
}

/** The lines and other parts in these nodes, with their place in lists. */
function unitsOf(nodes: readonly DocNode[], pos: number): Unit[] {
	const units: Unit[] = [];
	const visit = (node: DocNode, at: number, place: ListPlace) => {
		if (!isList(node)) return units.push({ node, pos: at, place });
		node.forEach((item, offset, index) => {
			let first = true;
			item.forEach((child, inside) => {
				// Only the first part in an item begins it, and the lists around it.
				const outer = first
					? place
					: place.map((level) => ({ ...level, starts: 0 as const }));
				const upper =
					index > 0 && first
						? place.map((level) => ({ ...level, starts: 0 as const }))
						: outer;
				visit(child, at + 2 + offset + inside, [
					...upper,
					{
						list: node.type.name,
						attrs: node.attrs,
						item: item.attrs,
						starts: !first ? 0 : index ? 1 : 2,
					},
				]);
				first = false;
			});
		});
		return 0;
	};
	let at = pos;
	for (const node of nodes) {
		visit(node, at, []);
		at += node.nodeSize;
	}
	return units;
}

/** The nodes that have these parts in these places. */
function build(units: readonly Unit[], like: DocNode): DocNode[] {
	const { nodes } = like.type.schema;
	interface Open {
		level: ListLevel;
		items: { attrs: Attrs; content: DocNode[] }[];
	}
	const top: DocNode[] = [];
	const open: Open[] = [];
	const close = (depth: number) => {
		while (open.length > depth) {
			const { level, items } = open.pop()!;
			const item = nodes[level.list === "taskList" ? "taskItem" : "listItem"]!;
			(open.at(-1)?.items.at(-1)!.content ?? top).push(
				nodes[level.list]!.create(
					level.attrs,
					items.map(({ attrs, content }) => item.create(attrs, content)),
				),
			);
		}
	};
	for (const [index, { node, place, back }] of units.entries()) {
		const joins = back || units[index - 1]?.back;
		let depth = 0;
		for (const [at, level] of place.entries()) {
			const now = open[depth];
			const same = now?.level.list === level.list;
			if (same && !level.starts) {
				depth++;
				continue;
			}
			// An item begins with a line. Where that has gone, what followed it
			// stands one level further out.
			if (at < place.length - 1 || node.type.name !== "paragraph") continue;
			if (same && (level.starts === 1 || joins)) {
				close(depth + 1);
				now.items.push({ attrs: level.item, content: [] });
			} else {
				close(depth);
				open.push({ level, items: [{ attrs: level.item, content: [] }] });
			}
			depth++;
		}
		close(depth);
		(open.at(-1)?.items.at(-1)!.content ?? top).push(node);
	}
	close(0);
	return top;
}

/** The part of the document whose lists the line at `pos` could be in. */
function around(doc: DocNode, pos: number) {
	const $pos = doc.resolve(pos);
	let { depth } = $pos;
	while (depth > 0 && isList($pos.node(depth - 1))) depth -= 2;
	const container = $pos.node(depth);
	const index = $pos.index(depth);
	const from = Math.max(0, index - 1);
	const to = Math.min(container.childCount, index + 2);
	return {
		nodes: container.children.slice(from, to),
		start: $pos.posAtIndex(from, depth),
	};
}

export function listPlace(doc: DocNode, pos: number): ListPlace {
	const $pos = doc.resolve(pos);
	if (!$pos.depth || !isList($pos.node(-1))) return [];
	const { nodes, start } = around(doc, pos);
	return unitsOf(nodes, start).find((unit) => unit.pos === pos)?.place ?? [];
}

/** Whether a line looks the same in both places. */
export const samePlace = (a: ListPlace, b: ListPlace) =>
	a.length === b.length &&
	a.every((level, index) => {
		const other = b[index]!;
		return (
			level.list === other.list &&
			!level.starts === !other.starts &&
			!level.item.checked === !other.item.checked
		);
	});

/**
 * Move the line at `pos` to another place in lists. Only what is around it is
 * written, so words someone types meanwhile stay. Returns its new position.
 */
export function putInPlace(
	tr: Transform,
	pos: number,
	place: ListPlace,
): number {
	const { nodes, start } = around(tr.doc, pos);
	const units = unitsOf(nodes, start);
	const index = units.findIndex((unit) => unit.pos === pos);
	const made = build(
		units.map((unit, at) =>
			at === index ? { ...unit, place, back: true } : unit,
		),
		tr.doc,
	);
	const next = tr.doc.type.schema.nodes.doc!.create(null, made);
	const now = unitsOf(made, 0);
	const unit = units[index]!;
	const size = nodes.reduce((sum, node) => sum + node.nodeSize, 0);
	const end = ({ node, pos: at }: Unit) => at + node.nodeSize;
	const span = (list: Unit[], first: number, last: number) => [
		index ? end(list[index - 1]!) : first,
		list[index + 1]?.pos ?? last,
	];
	const [from, to] = span(units, start, start + size) as [number, number];
	const [a, b] = span(now, 0, next.content.size) as [number, number];
	const at = now[index]!.pos;
	// Where a line beside this one cannot stay as deep as it was, all of them
	// are written.
	const depth = tr.doc.resolve(start).depth;
	const level = (doc: DocNode, one: number, two: number) =>
		doc.resolve(one).depth - doc.resolve(two).depth;
	if (
		tr.doc.resolve(from).depth - depth !== next.resolve(a).depth ||
		level(tr.doc, from, to) !== level(next, a, b)
	) {
		tr.replaceWith(start, start + size, made);
		return start + at;
	}
	// Public in the editor's engine, though its types leave it out.
	const written = next.slice(a, b) as Slice & {
		removeBetween(from: number, to: number): Slice;
	};
	tr.step(
		new ReplaceAroundStep(
			from,
			to,
			pos,
			end(unit),
			written.removeBetween(at - a, end(now[index]!) - a),
			at - a,
			true,
		),
	);
	return from + at - a;
}
