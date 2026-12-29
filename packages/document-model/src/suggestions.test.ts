import type { Node as DocNode } from "@tiptap/pm/model";
import {
	type Command,
	EditorState,
	TextSelection,
	type Transaction,
} from "@tiptap/pm/state";
import { liftListItem, sinkListItem, wrapInList } from "@tiptap/pm/schema-list";
import { addColumnAfter, deleteColumn } from "@tiptap/pm/tables";
import { canSplit } from "@tiptap/pm/transform";
import { describe, expect, it } from "vite-plus/test";
import { documentSchema } from "./schema";
import { withoutSuggestions, withoutThoseOf } from "./suggestion-marks";
import {
	carrySuggestions,
	decideSuggestions,
	suggestEdit,
	suggestionsIn,
} from "./suggestions";

const schema = documentSchema();
const ANA = { by: "ana", name: "Ana", at: "2026-01-01T10:00:00Z" };
const BO = { by: "bo", name: "Bo", at: "2026-01-01T11:00:00Z" };
const text = (value: string) => (value ? [{ type: "text", text: value }] : []);
const p = (value: string) => ({ type: "paragraph", content: text(value) });
const item = (...content: object[]) => ({ type: "listItem", content });
const cell = (value: string) => ({ type: "tableCell", content: [p(value)] });
const make = (...content: object[]) => {
	const doc = schema.nodeFromJSON({ type: "doc", content });
	doc.check();
	return doc;
};
const sample = () =>
	make(
		{ type: "heading", attrs: { level: 1 }, content: text("The plan") },
		p("One two three"),
		p(""),
		{
			type: "bulletList",
			content: [
				item(p("first"), {
					type: "bulletList",
					content: [item(p("inner one")), item(p("inner two"))],
				}),
				item(p("second")),
			],
		},
		{
			type: "taskList",
			content: ["call", "write"].map((value, index) => ({
				type: "taskItem",
				attrs: { checked: !index },
				content: [p(value)],
			})),
		},
		{ type: "codeBlock", content: text("const a = 1;") },
		{
			type: "table",
			content: [
				{ type: "tableRow", content: [cell("a"), cell("b")] },
				{ type: "tableRow", content: [cell("c"), cell("d")] },
			],
		},
		p("after the table"),
		{ type: "horizontalRule" },
		p("The end"),
	);

function random(seed: number) {
	let value = seed;
	return (below: number) => {
		value = (Math.imul(value, 1103515245) + 12345) & 0x7fffffff;
		return Math.floor((value / 0x7fffffff) * below) % below;
	};
}
const at = (doc: DocNode, pos: number) =>
	TextSelection.near(doc.resolve(Math.min(pos, doc.content.size))).head;

/** What one of the editor's commands does with the caret at `pos`. */
function command(state: EditorState, pos: number, run: Command) {
	const placed = EditorState.create({
		doc: state.doc,
		selection: TextSelection.create(state.doc, pos),
	});
	let made: Transaction | null = null;
	run(placed, (tr) => (made = tr));
	return made;
}

/** One edit like the keyboard makes them. */
function edit(
	state: EditorState,
	pick: (below: number) => number,
): Transaction | null {
	const { doc, tr } = state;
	const a = at(doc, pick(doc.content.size));
	const kind = pick(12);
	if (kind < 2)
		return tr
			.setSelection(TextSelection.create(tr.doc, a))
			.insertText(["x", "new words", "y "][pick(3)]!, a);
	if (kind === 2) {
		const $a = doc.resolve(a);
		const depth = $a.node(-1)?.type.name === "listItem" ? 2 : 1;
		return canSplit(doc, a, depth) ? tr.split(a, depth) : null;
	}
	if (kind === 7) {
		const $a = doc.resolve(a);
		const line = $a.parent;
		return !line.isTextblock || line.type.name === "codeBlock"
			? null
			: pick(2)
				? tr.setBlockType(a, a, schema.nodes.heading!, { level: 1 + pick(3) })
				: tr.setNodeAttribute($a.before(), "textAlign", "center");
	}
	if (kind === 8) {
		const rows: { pos: number; node: DocNode }[] = [];
		doc.descendants((node, pos) => {
			if (node.type.name === "tableRow") rows.push({ node, pos });
		});
		const row = rows[pick(rows.length || 1)];
		if (!row) return null;
		const end = row.pos + row.node.nodeSize;
		return pick(2)
			? tr.insert(
					end,
					schema.nodeFromJSON({
						type: "tableRow",
						content: [cell(""), cell("")],
					}),
				)
			: tr.delete(row.pos, end);
	}
	if (kind > 8) {
		const $a = doc.resolve(a);
		const place = $a.node(-1)?.type;
		if (kind === 9 && place?.name === "taskItem")
			return tr.setNodeAttribute(
				$a.before(-1),
				"checked",
				!$a.node(-1).attrs.checked,
			);
		const { bulletList, orderedList, taskList } = schema.nodes;
		return command(
			state,
			a,
			kind === 11
				? pick(2)
					? addColumnAfter
					: deleteColumn
				: place && /Item$/.test(place.name)
					? pick(2)
						? liftListItem(place)
						: sinkListItem(place)
					: wrapInList([bulletList, orderedList, taskList][pick(3)]!),
		);
	}
	const b = at(doc, a + 1 + pick(kind === 3 ? 4 : 40));
	if (doc.resolve(a).node(1) !== doc.resolve(b).node(1) && pick(2)) return null;
	const from = Math.min(a, b);
	const to = Math.max(a, b);
	if (from === to) return null;
	tr.setSelection(TextSelection.create(tr.doc, from, to));
	if (kind === 6) {
		const mark = schema.marks[pick(2) ? "bold" : "italic"]!.create();
		return doc.rangeHasMark(from, to, mark.type)
			? tr.removeMark(from, to, mark)
			: tr.addMark(from, to, mark);
	}
	return kind === 5
		? tr.insertText("instead", from, to)
		: tr.deleteRange(from, to);
}

const json = (doc: DocNode) =>
	schema.nodeFromJSON(JSON.parse(JSON.stringify(doc)));

describe("suggested changes", () => {
	it("never change the text until someone accepts them", () => {
		let carried = 0;
		let accepted = 0;
		for (let seed = 1; seed <= 150; seed++) {
			const pick = random(seed * 7919);
			const start = sample();
			let state = EditorState.create({ doc: start });
			for (let count = 0; count < 12; count++) {
				const me = pick(2) ? ANA : BO;
				const plain = edit(state, pick);
				const next = plain?.docChanged && suggestEdit(state, plain, me);
				if (!next) continue;
				next.doc.check();
				const where = `seed ${seed}, edit ${count}`;
				expect(withoutSuggestions(next.doc).eq(start), where).toBe(true);
				// Nobody changes what someone else suggested.
				expect(
					withoutThoseOf(next.doc, me.by).eq(withoutThoseOf(state.doc, me.by)),
					where,
				).toBe(true);
				expect(json(next.doc).eq(next.doc), where).toBe(true);
				state = state.apply(next);
			}
			for (const accept of [true, false]) {
				const done = decideSuggestions(state.tr, accept).doc;
				done.check();
				expect(suggestionsIn(done)).toEqual([]);
			}
			let one = state;
			for (let left = 200; left && suggestionsIn(one.doc).length; left--) {
				const list = suggestionsIn(one.doc);
				one = one.apply(
					decideSuggestions(one.tr, false, [list[pick(list.length)]!]),
				);
			}
			expect(one.doc.eq(start), `seed ${seed}, one by one`).toBe(true);
			// Accepted, an edit is what it would have been without suggesting.
			const before = EditorState.create({ doc: start });
			const plain = edit(before, pick);
			if (!plain?.docChanged) continue;
			const alone = suggestEdit(before, plain, ANA);
			if (
				alone &&
				decideSuggestions(before.apply(alone).tr, true).doc.eq(plain.doc)
			)
				accepted++;
			// Someone changes the text without knowing of the suggestions.
			if (suggestionsIn(state.doc).length) {
				const both = carrySuggestions(state.doc, plain.doc);
				expect(withoutSuggestions(both).eq(plain.doc)).toBe(true);
				if (suggestionsIn(both).length) carried++;
			}
		}
		expect(accepted).toBeGreaterThan(100);
		expect(carried).toBeGreaterThan(100);
	});

	it("are counted one by one in a list", () => {
		const start = make({
			type: "bulletList",
			content: [item(p("a")), item(p("b")), item(p("c"))],
		});
		let state = EditorState.create({ doc: start });
		for (const word of ["c", "a"]) {
			let pos = 0;
			start.descendants((node, found) => {
				if (node.text === word) pos = found + 1;
			});
			state = state.apply(suggestEdit(state, state.tr.split(pos, 2), ANA)!);
		}
		expect(suggestionsIn(state.doc).map(({ added }) => added)).toEqual([
			"\n",
			"\n",
		]);
	});

	it("of a moved paragraph is one, also when it is accepted or refused", () => {
		const start = make(p("One"), p("Two"), p("Three"));
		const state = EditorState.create({ doc: start });
		const line = start.child(0);
		const moved = state.tr.delete(0, line.nodeSize);
		moved.insert(moved.doc.content.size, line);
		const { doc, tr } = state.apply(suggestEdit(state, moved, ANA)!);
		const list = suggestionsIn(doc);
		expect(list).toHaveLength(1);
		expect(list[0]!.moved).toBeDefined();
		expect(decideSuggestions(tr, true, list).doc.eq(moved.doc)).toBe(true);
		const { tr: again } = EditorState.create({ doc });
		expect(decideSuggestions(again, false, list).doc.eq(start)).toBe(true);
	});
});
