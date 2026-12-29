import { Extension } from "@tiptap/core";
import {
	DOMSerializer,
	type Node as DocNode,
	type Slice,
} from "@tiptap/pm/model";
import { Plugin } from "@tiptap/pm/state";

/** Copied words for a program that takes plain text: one line per line, tabs between cells. */
export function copiedText({ content }: Slice): string {
	const lines: string[] = [];
	const inline = (node: DocNode) =>
		node.textBetween(0, node.content.size, " ", (leaf) =>
			leaf.type.name === "hardBreak"
				? "\n"
				: (leaf.type.spec.leafText?.(leaf) ?? ""),
		);
	const add = (node: DocNode, indent: string, marker: string) => {
		if (node.isTextblock) lines.push(indent + marker + inline(node));
		else if (node.type.name === "tableRow")
			lines.push(
				node.children
					.map((cell) => inline(cell).replace(/\s+/g, " "))
					.join("\t"),
			);
		else if (/List$/.test(node.type.name))
			node.forEach((item, _offset, index) => {
				const mark =
					node.type.name === "orderedList"
						? `${(Number(node.attrs.start) || 1) + index}. `
						: node.type.name === "taskList"
							? item.attrs.checked
								? "[x] "
								: "[ ] "
							: "- ";
				item.forEach((child, _at, position) =>
					position ? add(child, `${indent}  `, "") : add(child, indent, mark),
				);
			});
		else node.forEach((child) => add(child, indent, ""));
	};
	if (content.firstChild?.isInline)
		return content.textBetween(0, content.size, "\n", " ");
	// Only words inside one line were chosen: the line's marker is not among them.
	let only: DocNode | null = null;
	let blocks = 0;
	content.descendants((node) => {
		if (!node.isTextblock) return;
		only = node;
		blocks++;
		return false;
	});
	if (blocks === 1) return inline(only!);
	content.forEach((node) => add(node, "", ""));
	return lines.join("\n");
}

const CELL = "border:1px solid #c8c8c8;padding:4px 8px;vertical-align:top;";
/** A copied table keeps its lines in mail and other programs without our styles. */
export const DocCopy = Extension.create({
	name: "copy",
	addProseMirrorPlugins() {
		const { nodes, marks } = DOMSerializer.fromSchema(this.editor.schema);
		const styled =
			(name: string, style: string) =>
			(node: DocNode): ReturnType<(typeof nodes)[string]> => {
				const [tag, attributes, ...rest] = nodes[name]!(node) as [
					string,
					Record<string, string>,
					...unknown[],
				];
				return [
					tag,
					{ ...attributes, style: style + (attributes.style ?? "") },
					...rest,
				];
			};
		return [
			new Plugin({
				props: {
					clipboardTextSerializer: copiedText,
					clipboardSerializer: new DOMSerializer(
						{
							...nodes,
							table: styled("table", "border-collapse:collapse;"),
							tableCell: styled("tableCell", CELL),
							tableHeader: styled("tableHeader", CELL),
						},
						marks,
					),
				},
			}),
		];
	},
	// Before the editor's own plain text, which leaves a blank line per level.
	priority: 1000,
});
