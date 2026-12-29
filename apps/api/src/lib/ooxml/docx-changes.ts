import type { OsRichTextNode } from "@tedix/api-contract/schemas/os-output-document";
import type {
	BlockSuggestions,
	Suggester,
	SuggestionKind,
} from "@tedix/document-model/suggestion-marks";
import type { DocumentAssets } from "./docx-package-types";
import { xmlEscape } from "./zip";

/**
 * Suggested changes as Word's tracked changes.
 *
 * In a document a line says that the break before it is new or goes. In Word
 * the paragraph mark at the end of the line before says that, or the
 * paragraph's own when all of it is new or goes.
 */
export interface WordChanges {
	/** Of the mark that ends the paragraph, or of the rows of a table. */
	end?: BlockSuggestions;
	/** Of everything in a line or part, such as its checkbox. */
	all?: BlockSuggestions;
}

const KINDS = [
	["insert", "suggestInsert"],
	["delete", "suggestDelete"],
] as const;

export function inlineChange(node: OsRichTextNode): BlockSuggestions {
	return Object.fromEntries(
		KINDS.flatMap(([kind, name]) => {
			const mark = node.marks?.find(({ type }) => type === name);
			return mark ? [[kind, mark.attrs]] : [];
		}),
	);
}

/** Where every tracked change of a document goes in Word. */
export function wordChanges(
	nodes: readonly OsRichTextNode[],
): Map<OsRichTextNode, WordChanges> {
	const found = new Map<OsRichTextNode, WordChanges>();
	const at = (node: OsRichTextNode) => {
		let changes = found.get(node);
		if (!changes) found.set(node, (changes = {}));
		return changes;
	};
	// Lines that can join, in order.
	let lines: OsRichTextNode[] = [];
	const finish = () => {
		for (const [index, line] of lines.entries()) {
			const suggest = suggestOf(line);
			for (const [kind] of KINDS) {
				const who = suggest[kind];
				if (!who) continue;
				const whole = (line.content ?? []).every(
					(child) => inlineChange(child)[kind],
				);
				if (whole) at(line).all = { ...at(line).all, [kind]: who };
				let place = index;
				if (!whole || index === lines.length - 1)
					do place--;
					while (place >= 0 && found.get(lines[place]!)?.end?.[kind]);
				const end = at(lines[Math.max(0, place)]!);
				end.end = { ...end.end, [kind]: who };
			}
		}
		lines = [];
	};
	const visit = (node: OsRichTextNode, around: BlockSuggestions) => {
		const line = /^(paragraph|heading|codeBlock)$/.test(node.type);
		const closed = /^(table|tableRow|tableCell|tableHeader|details\w*)$/.test(
			node.type,
		);
		const part = closed || /^(image|pageBreak|horizontalRule)$/.test(node.type);
		const change = part ? { ...around, ...suggestOf(node) } : around;
		if (part) finish();
		if (Object.keys(change).length && (part || line))
			Object.assign(at(node), { end: change, all: change });
		if (line) lines.push(node);
		else for (const child of node.content ?? []) visit(child, change);
		if (part) finish();
	};
	for (const node of nodes) visit(node, {});
	finish();
	return found;
}

const suggestOf = (node: OsRichTextNode) =>
	(node.attrs?.suggest ?? {}) as BlockSuggestions;

/** Words or a line whose formatting was another before. */
export function changedFormat(
	name: "rPr" | "pPr",
	who: Suggester | undefined,
	was: string,
	assets: DocumentAssets,
): string {
	return who
		? `<w:${name}Change ${attributes(who, assets)}><w:${name}>${was}</w:${name}></w:${name}Change>`
		: "";
}

const tag = (kind: SuggestionKind) => (kind === "insert" ? "ins" : "del");
function attributes(
	{ name, at }: { name: string; at: string },
	assets: DocumentAssets,
) {
	const date = Date.parse(at);
	return `w:id="${++assets.changeCount}" w:author="${xmlEscape(name || "Teammate")}"${date > 0 ? ` w:date="${new Date(date).toISOString().slice(0, 19)}Z"` : ""}`;
}

/** Runs that were inserted, deleted or both. */
export function changedRuns(
	xml: string,
	change: BlockSuggestions | undefined,
	assets: DocumentAssets,
): string {
	if (!xml || !change) return xml;
	if (change.delete)
		xml = `<w:del ${attributes(change.delete, assets)}>${xml.replace(/(<\/?w:)t(?=[ >])/g, "$1delText")}</w:del>`;
	return change.insert
		? `<w:ins ${attributes(change.insert, assets)}>${xml}</w:ins>`
		: xml;
}

/** The change of a paragraph mark or table row, inside its properties. */
export const changedEnd = (
	change: BlockSuggestions | undefined,
	assets: DocumentAssets,
): string =>
	KINDS.map(([kind]) => {
		const who = change?.[kind];
		return who ? `<w:${tag(kind)} ${attributes(who, assets)}/>` : "";
	}).join("");
