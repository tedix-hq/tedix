import type { OsOutputContent } from "@tedix/api-contract/schemas/os-output-content";
import type { OsRichTextDocument } from "@tedix/api-contract/schemas/os-output-document";
import { blocksFromRichText } from "@tedix/api-contract/utils/os-document";
import type { Node as DocNode } from "@tiptap/pm/model";
import { Transform } from "@tiptap/pm/transform";
import { documentSchema } from "./schema";
import { mergeDocs } from "./steps";
import {
	hasSuggestions,
	settle,
	suggestedBy,
	type Suggester,
	withoutSuggestions,
	withoutThoseOf,
} from "./suggestion-marks";
import { carrySuggestions, suggestBetween } from "./suggestions";

type SavedDocument = Extract<OsOutputContent, { kind: "document" }>;

/** A document as it is saved: only lines with suggestions say so. */
function savedNodes(doc: DocNode): OsRichTextDocument {
	return JSON.parse(JSON.stringify(doc), (key, value) =>
		key === "suggest" && value === null ? undefined : value,
	) as OsRichTextDocument;
}

/**
 * The text of a document and, beside it, the same with its open suggestions.
 * What reads the text knows nothing of suggestions.
 */
export function savedText(
	doc: DocNode,
	before: Pick<SavedDocument, "suggested">,
): Pick<SavedDocument, "richText" | "suggested"> {
	const richText = savedNodes(withoutSuggestions(doc));
	if (hasSuggestions(doc)) return { richText, suggested: savedNodes(doc) };
	return before.suggested === undefined
		? { richText }
		: { richText, suggested: null };
}

/** The document as it is saved, with its open suggestions. */
function opened({ richText, suggested }: SavedDocument): DocNode {
	const schema = documentSchema();
	const text = schema.nodeFromJSON(richText);
	return suggested
		? carrySuggestions(schema.nodeFromJSON(suggested), text)
		: text;
}

/** The text of a saved document with its open suggestions in it. */
export const withOpenSuggestions = (content: SavedDocument) =>
	savedNodes(opened(content));

const withText = (content: SavedDocument, doc: DocNode): SavedDocument => {
	const text = savedText(doc, content);
	return { ...content, ...text, blocks: blocksFromRichText(text.richText) };
};

function decided(doc: DocNode, by: string, accept: boolean): DocNode {
	const tr = new Transform(doc);
	settle(tr, (kind, who) =>
		who.by === by
			? (kind === "insert") === accept
				? "keep"
				: "drop"
			: "leave",
	);
	return tr.doc;
}

function hasThoseOf(node: DocNode, by: string): boolean {
	return (
		(["insert", "delete"] as const).some(
			(kind) => suggestedBy(node, kind)?.by === by,
		) || node.children.some((child) => hasThoseOf(child, by))
	);
}

/** The text as it reads once everything `by` suggests is accepted. */
export function textAsSuggestedBy(
	content: SavedDocument,
	by: string,
): SavedDocument {
	const { suggested: _suggested, ...text } = content;
	return withText(text, withoutSuggestions(decided(opened(content), by, true)));
}

/**
 * The saved document in which `person` suggests that its text becomes that of
 * `wanted`. It takes the place of what they suggested in it before. Null when
 * suggestions cannot say the whole change, such as one of formatting.
 */
export function withTextSuggested(
	content: SavedDocument,
	wanted: SavedDocument,
	person: Suggester,
): SavedDocument | null {
	try {
		const others = withoutThoseOf(opened(content), person.by);
		const text = withoutSuggestions(others);
		const after = documentSchema().nodeFromJSON(wanted.richText);
		after.check();
		const { doc, left } = suggestBetween(
			others,
			others.eq(text) ? after : mergeDocs(text, after, others),
			person,
		);
		doc.check();
		const whole =
			!left &&
			withoutThoseOf(doc, person.by).eq(others) &&
			withoutSuggestions(decided(doc, person.by, true)).eq(after);
		return whole
			? { ...content, suggested: savedText(doc, content).suggested }
			: null;
	} catch {
		return null;
	}
}

/**
 * The saved document with everything `by` suggests accepted or refused; null
 * when nothing of theirs is open in it any more.
 */
export function withThoseDecided(
	content: SavedDocument,
	by: string,
	accept: boolean,
): SavedDocument | null {
	const doc = opened(content);
	return hasThoseOf(doc, by)
		? withText(content, decided(doc, by, accept))
		: null;
}
