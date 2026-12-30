import {
	OsOutputContentInputSchema,
	type OsOutputContentInput,
	type OsOutputContent,
} from "@tedix/api-contract/schemas/os-output-content";
import {
	blocksFromRichText,
	markdownDocument,
	normalizeOsDocumentInput,
} from "@tedix/api-contract/utils/os-document";
import { canonicalizeOutputContent } from "./os-output-content";

/**
 * A body accepted when an output is created or revised, normalized to the one
 * stored content shape: a markdown string becomes a document, a document's
 * rich text is expanded and projected to blocks, and a sheet or presentation
 * gains its workbook or deck when the writer sent only the projection.
 */
export function normalizeOsOutputInput(
	input: OsOutputContentInput | string,
): OsOutputContent {
	if (typeof input === "string") {
		const richText = markdownDocument(input);
		return { kind: "document", richText, blocks: blocksFromRichText(richText) };
	}
	const parsed = OsOutputContentInputSchema.parse(input);
	if (parsed.kind !== "document") return canonicalizeOutputContent(parsed);
	const { parseMarkdown, ...document } = parsed;
	const { richText } = document;
	if (parseMarkdown === false && richText)
		return { ...document, richText, blocks: blocksFromRichText(richText) };
	return normalizeOsDocumentInput(document);
}

/**
 * A body written by something that knows nothing of suggested changes keeps the
 * open ones. The editor puts them on the new text when it opens.
 */
export function keepSuggestions(
	next: OsOutputContent,
	current: OsOutputContent,
): OsOutputContent {
	return next.kind === "document" &&
		next.suggested === undefined &&
		current.kind === "document" &&
		current.suggested
		? { ...next, suggested: current.suggested }
		: next;
}
