import type { Node as DocNode, ResolvedPos } from "@tiptap/pm/model";
import { TableMap } from "@tiptap/pm/tables";
import type { DocTaskRow } from "../lib/doc-task-draft";
import type { Editor } from "./doc-engine";

function sourceAt(position: ResolvedPos) {
	let list: DocNode | undefined;
	for (let depth = position.depth; depth > 0; depth--) {
		const node = position.node(depth);
		if (node.type.name === "table") return list ?? node;
		if (node.type.name === "taskList") list = node;
	}
	return list;
}

const text = (node: DocNode) =>
	node.textBetween(0, node.content.size, " ", " ").replace(/\s+/gu, " ").trim();

export function selectedTaskRows(editor: Editor): DocTaskRow[] | undefined {
	const { $from, $to } = editor.state.selection;
	const source = sourceAt($from);
	if (!source || source !== sourceAt($to)) return;

	if (source.type.name === "taskList") {
		const rows: DocTaskRow[] = [];
		source.descendants((node) => {
			const title = checklistTaskTitle(node);
			if (title) rows.push({ title });
		});
		return rows;
	}

	const map = TableMap.get(source);
	if (map.problems?.length || map.height < 2) return;
	const cells = (row: number) =>
		Array.from({ length: map.width }, (_, column) =>
			text(source.nodeAt(map.map[row * map.width + column]!)!),
		);
	const headers = cells(0).map((header) =>
		header.toLowerCase().replace(/[*:]$/, "").trim(),
	);
	const column = (names: readonly string[]) =>
		headers.findIndex((header) => names.includes(header));
	const titleIndex = column([
		"task",
		"task name",
		"title",
		"name",
		"summary",
		"to do",
		"todo",
		"what",
		"aufgabe",
		"titel",
		"was",
	]);
	const ownerIndex = column([
		"owner",
		"assignee",
		"assigned to",
		"person",
		"responsible",
		"who",
		"assignee email",
		"email",
		"e-mail",
		"zuständig",
		"verantwortlich",
		"wer",
	]);
	const dueIndex = column([
		"due",
		"due date",
		"deadline",
		"due on",
		"date",
		"fällig",
		"fällig am",
	]);
	if (Math.min(titleIndex, ownerIndex, dueIndex) < 0) return;
	// Merged headers spanning two meanings do not identify separate columns.
	if (
		new Set([titleIndex, ownerIndex, dueIndex].map((index) => map.map[index]))
			.size !== 3
	)
		return;
	return Array.from({ length: map.height - 1 }, (_, index) =>
		cells(index + 1),
	).flatMap((row) => {
		const title = row[titleIndex]!.slice(0, 500);
		const owner = row[ownerIndex]!.slice(0, 500);
		const due = row[dueIndex]!.slice(0, 500);
		return title || owner || due ? [{ title, owner, due }] : [];
	});
}

export function checklistTaskTitle(node: DocNode): string {
	return node.type.name === "taskItem" && node.firstChild
		? text(node.firstChild).slice(0, 500).trimEnd()
		: "";
}
