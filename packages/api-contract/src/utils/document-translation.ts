import type { OsOutputContent } from "../schemas/os-output-content";
import type { OsRichTextNode } from "../schemas/os-output-document";
import type { DocumentTranslationInput } from "../schemas/os-document-translation";
import { blocksFromRichText } from "@tedix/api-contract/utils/os-document";

type Doc = Extract<OsOutputContent, { kind: "document" }>;

// Keep numeric literals verbatim, including German long dates and currency.
const month =
	"Januar|Februar|März|April|Mai|Juni|Juli|August|September|Oktober|November|Dezember";
const currency = "EUR|CHF|USD|GBP|€|\\$|£";
const number = "[+−-]?\\p{Nd}+(?:(?:[.,:/-]|[\\u00a0\\u202f])\\p{Nd}+)*";
const numeric = new RegExp(
	`\\p{Nd}{1,2}\\.\\s+(?:${month})\\s+\\p{Nd}{4}|(?:${currency})\\s*${number}|${number}(?:\\s*(?:${currency}|%))?`,
	"gu",
);

function visitText(
	nodes: OsRichTextNode[],
	visit: (text: string, containers: string[]) => string,
	containers: string[] = [],
): OsRichTextNode[] {
	return nodes.map((node) => {
		if (node.type === "text" && node.text?.trim())
			return { ...node, text: visit(node.text, containers) };
		if (node.content)
			return {
				...node,
				content: visitText(node.content, visit, [...containers, node.type]),
			};
		return node;
	});
}

export function documentTranslationRows(document: Doc) {
	const rows: { text: string; containers: string[] }[] = [];
	visitText(document.richText.content, (text, containers) => {
		rows.push({ text, containers });
		return text;
	});
	return rows;
}

function nameCount(text: string, name: string) {
	const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	return [
		...text.matchAll(
			new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, "gu"),
		),
	].length;
}

export function translationDiscrepancy(
	source: string,
	draft: string,
	names: readonly string[],
) {
	const before = source.match(numeric) ?? [];
	const after = draft.match(numeric) ?? [];
	const numbersChanged =
		before.length !== after.length ||
		before.some((value, i) => value !== after[i]);
	const namesChanged = names.filter(
		(name) => nameCount(source, name) !== nameCount(draft, name),
	);
	return numbersChanged || namesChanged.length
		? {
				numbers: numbersChanged ? { before, after } : undefined,
				names: namesChanged,
			}
		: undefined;
}

/** Replace only nonblank text leaves: no caller can replace structure or assets. */
export function translatedDocument(
	document: Doc,
	{ text, protectedNames }: DocumentTranslationInput,
): Doc | undefined {
	let index = 0;
	let valid = true;
	const content = visitText(document.richText.content, (source) => {
		const draft = text[index++];
		if (
			!draft?.trim() ||
			translationDiscrepancy(source, draft, protectedNames)
		) {
			valid = false;
			return source;
		}
		return `${source.match(/^\s*/u)![0]}${draft.trim()}${source.match(/\s*$/u)![0]}`;
	});
	if (!valid || index !== text.length || !text.length) return undefined;
	const richText = { ...document.richText, content };
	return {
		...document,
		richText,
		blocks: blocksFromRichText(richText),
		suggested: null,
	};
}
