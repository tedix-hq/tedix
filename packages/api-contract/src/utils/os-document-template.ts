import type { OsOutputContent } from "../schemas/os-output-content";
import type {
	OsDocumentLook,
	OsRichTextNode,
} from "../schemas/os-output-document";
import { blocksFromRichText } from "@tedix/api-contract/utils/os-document";

/**
 * A template is a document with fields to fill in, written as `{{Customer}}`.
 * A kind may follow the name: `{{Offer date|date}}`.
 */
type DocumentContent = Extract<OsOutputContent, { kind: "document" }>;
export const DOCUMENT_FIELD_KINDS = [
	"text",
	"lines",
	"date",
	"number",
] as const;
export interface DocumentField {
	name: string;
	kind: (typeof DOCUMENT_FIELD_KINDS)[number];
}

export const DOCUMENT_FIELD =
	/\{\{\s*([^{}|\n]{1,60}?)\s*(?:\|\s*(text|lines|date|number)\s*)?\}\}/g;

const key = (name: string) => name.trim().toLowerCase();

/** A line's text, with one character for everything that is not text. */
const lineText = (nodes: readonly OsRichTextNode[]) =>
	nodes.map((node) => node.text ?? "\ufffc").join("");

function visitLines(
	nodes: readonly OsRichTextNode[],
	visit: (line: OsRichTextNode) => void,
) {
	for (const node of nodes) {
		if (node.content?.some((child) => child.text !== undefined)) visit(node);
		else if (node.content) visitLines(node.content, visit);
	}
}

/** The fields of a document in the order they appear, each name once. */
export function documentFields(
	content: Partial<Pick<DocumentContent, "richText" | "appearance">>,
): DocumentField[] {
	const found = new Map<string, DocumentField>();
	const read = (text: string) => {
		for (const [, name, kind] of text.matchAll(DOCUMENT_FIELD)) {
			const known = found.get(key(name!));
			if (!known)
				found.set(key(name!), {
					name: name!,
					kind: (kind as DocumentField["kind"] | undefined) ?? "text",
				});
			else if (kind && known.kind === "text")
				known.kind = kind as DocumentField["kind"];
		}
	};
	visitLines(content.richText?.content ?? [], (line) =>
		read(lineText(line.content!)),
	);
	read(content.appearance?.footer ?? "");
	return [...found.values()];
}

/** Names in `fields` that the document does not have. */
export function unknownDocumentFields(
	content: DocumentContent,
	fields: Readonly<Record<string, string>>,
): string[] {
	const known = new Set(documentFields(content).map(({ name }) => key(name)));
	return Object.keys(fields).filter((name) => !known.has(key(name)));
}

type Mark = NonNullable<OsRichTextNode["marks"]>[number];

function fillLine(
	line: OsRichTextNode,
	values: Map<string, string>,
	markOf?: (name: string, source: string) => Mark | undefined,
) {
	const matches = [...lineText(line.content!).matchAll(DOCUMENT_FIELD)].filter(
		([, name]) => values.has(key(name!)),
	);
	for (const match of matches.reverse()) {
		const from = match.index;
		const to = from + match[0].length;
		const value = values.get(key(match[1]!))!;
		const mark = markOf?.(match[1]!, match[0]);
		let at = 0;
		let written = false;
		line.content = line.content!.flatMap((node) => {
			const start = at;
			at += node.text === undefined ? 1 : node.text.length;
			if (node.text === undefined || at <= from || start >= to) return [node];
			const parts: OsRichTextNode[] = [];
			const add = (text: string) => {
				if (text) parts.push({ ...node, text });
			};
			const addValue = (text: string) => {
				if (text)
					parts.push({
						...node,
						text,
						...(mark
							? {
									marks: [
										...(node.marks ?? []).filter(
											({ type }) => type !== mark.type,
										),
										mark,
									],
								}
							: {}),
					});
			};
			add(node.text.slice(0, Math.max(0, from - start)));
			// A field can run over several formats; the value takes the first.
			if (!written)
				value.split("\n").forEach((part, index) => {
					if (index) parts.push({ type: "hardBreak" });
					addValue(part);
				});
			written = true;
			add(node.text.slice(to - start));
			return parts;
		});
	}
}

/** Write values into the fields. Fields without a value stay as they are. */
export function fillDocumentFields(
	content: DocumentContent,
	fields: Readonly<Record<string, string>>,
): DocumentContent {
	const values = new Map(
		Object.entries(fields)
			.filter(([, value]) => value.trim())
			.map(([name, value]) => [key(name), value.trim()]),
	);
	const next = structuredClone(content);
	visitLines(next.richText?.content ?? [], (line) => fillLine(line, values));
	// Search and agents read the blocks, so they carry the values too.
	if (next.richText) next.blocks = blocksFromRichText(next.richText);
	const footer = next.appearance?.footer;
	if (footer)
		next.appearance!.footer = footer
			.replace(DOCUMENT_FIELD, (field, name: string) =>
				(values.get(key(name)) ?? field).replace(/\s*\n\s*/g, ", "),
			)
			.slice(0, 200);
	return next;
}

/** Text with the names of its empty fields, as a person reads it. */
export const withFieldNames = (text: string) =>
	text.replace(DOCUMENT_FIELD, "$1");

/** How a field is written in the text. */
export const writtenField = ({ name, kind }: DocumentField) =>
	kind === "text" ? `{{${name}}}` : `{{${name}|${kind}}}`;

/**
 * The document as a person reads it: an empty field shows its name, never how
 * it is written. `mark` puts a mark on each of those names.
 */
export function readableDocument<
	T extends Partial<
		Pick<DocumentContent, "richText" | "suggested" | "appearance" | "blocks">
	>,
>(
	content: T,
	{ mark }: { mark?: (field: DocumentField, source: string) => Mark } = {},
): T {
	const fields = new Map(
		[
			...(content.suggested
				? documentFields({ richText: content.suggested })
				: []),
			...documentFields(content),
		].map((field) => [key(field.name), field]),
	);
	if (!fields.size) return content;
	const names = new Map([...fields].map(([id, { name }]) => [id, name]));
	const next = structuredClone(content);
	for (const text of [next.richText, next.suggested])
		visitLines(text?.content ?? [], (line) =>
			fillLine(
				line,
				names,
				mark && ((name, source) => mark(fields.get(key(name))!, source)),
			),
		);
	if (next.richText && next.blocks)
		next.blocks = blocksFromRichText(next.richText);
	if (next.appearance?.footer)
		next.appearance.footer = withFieldNames(next.appearance.footer);
	return next;
}

/** The document in another look. Its text and its own settings stay. */
export function withDocumentLook(
	content: DocumentContent,
	look: OsDocumentLook | undefined,
): DocumentContent {
	const { look: _old, ...own } = content.appearance ?? {
		typeface: "sans" as const,
		wide: false,
	};
	return { ...content, appearance: { ...own, ...(look && { look }) } };
}

/** What a document keeps when it is saved to make others from. */
export function savedDocument(
	content: DocumentContent,
	savedAs: "look" | "template",
): DocumentContent {
	const { suggested: _open, ...rest } = content;
	if (savedAs === "template") return rest;
	return {
		kind: "document",
		blocks: [],
		richText: { type: "doc", content: [{ type: "paragraph" }] },
		...(content.appearance && { appearance: content.appearance }),
	};
}
