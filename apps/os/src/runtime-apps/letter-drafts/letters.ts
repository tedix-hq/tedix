import type {
	DocumentContent,
	SheetContent,
} from "@tedix/api-contract/schemas/os-output-content";
import type { OsRichTextNode } from "@tedix/api-contract/schemas/os-output-document";
import { DOCUMENT_FIELD } from "@tedix/api-contract/utils/os-document-template";
import { documentBlockText } from "@tedix/api-contract/utils/os-document";

const fieldKey = (name: string) => name.trim().toLowerCase();

function nodeText(node: OsRichTextNode): string {
	if (node.text !== undefined) return node.text;
	if (node.type === "hardBreak") return "\n";
	const children = node.content ?? [];
	const inline = children.some((child) => child.text !== undefined);
	return children.map(nodeText).join(inline ? "" : "\n");
}

export function readTemplate(document: DocumentContent) {
	const text = [
		document.richText
			? document.richText.content.map(nodeText).join("\n\n")
			: document.blocks.flatMap(documentBlockText).join("\n\n"),
		document.appearance?.footer,
	]
		.filter(Boolean)
		.join("\n\n");
	const fields = new Map<string, string>();
	for (const [, name] of text.matchAll(DOCUMENT_FIELD)) {
		const label = name!.trim();
		if (label && !fields.has(fieldKey(label)))
			fields.set(fieldKey(label), label);
	}
	return { text, fields: [...fields.values()] };
}

export function readSheets(content: SheetContent) {
	return (
		content.workbook?.sheets
			.filter((sheet) => !sheet.hidden)
			.map((sheet) => ({
				id: sheet.id,
				name: sheet.name,
				columns: sheet.columns.map(({ label }) => label),
				rows: sheet.rows.map((row) => row.map((cell) => cell?.value ?? null)),
			})) ?? [
			{ id: "", name: "", columns: content.columns, rows: content.rows },
		]
	);
}

export interface LetterDraft {
	row: number;
	values: string[];
	reviewed: boolean;
}

export function makeDrafts(
	rows: ReadonlyArray<ReadonlyArray<string | number | boolean | null>>,
	mapping: readonly number[],
	firstRowIsHeader: boolean,
): LetterDraft[] {
	const start = firstRowIsHeader ? 1 : 0;
	return rows.slice(start).map((cells, index) => ({
		row: start + index + 1,
		values: mapping.map((column) => String(cells[column] ?? "").trim()),
		reviewed: false,
	}));
}

export function letterText(
	template: ReturnType<typeof readTemplate>,
	draft: LetterDraft,
) {
	const values = new Map(
		template.fields.map((field, index) => [
			fieldKey(field),
			draft.values[index],
		]),
	);
	return template.text.replace(
		DOCUMENT_FIELD,
		(match, name: string) => values.get(fieldKey(name))?.trim() || match,
	);
}

export function isComplete(draft: LetterDraft) {
	return draft.values.every((value) => value.trim().length > 0);
}
