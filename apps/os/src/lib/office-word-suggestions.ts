import type { OsOutputContent } from "@tedix/api-contract/schemas/os-output-content";
import type { ImportedWordComment } from "@tedix/api-contract/schemas/os-output-comments";
import type { OsRichTextNode } from "@tedix/api-contract/schemas/os-output-document";
import type { OfficeFileContent } from "@tedix/api-contract/utils/office-file-read";
import {
	blocksFromRichText,
	normalizeOsDocumentInput,
} from "@tedix/api-contract/utils/os-document";
import { passageLinesOf } from "@tedix/api-contract/utils/text-passage";
import { savedText } from "@tedix/document-model/saved";
import { documentSchema } from "@tedix/document-model/schema";
import { decideSuggestions } from "@tedix/document-model/suggestions";
import { EditorState } from "@tiptap/pm/state";
import { wordCopyContent } from "./office-file-copy";

/** What a text says, leaving aside spaces around a line. */
const reading = (content: OsRichTextNode[]) =>
	JSON.stringify(blocksFromRichText({ type: "doc", content }), (_key, value) =>
		typeof value === "string" ? value.replace(/\s+/g, " ").trim() : value,
	);

/**
 * The copy of a Word file with tracked changes: its text as it was before
 * them, and each of them as an open suggestion. Null when they cannot say
 * exactly what the file says, both with all of them accepted and refused.
 */
export function trackedWordCopy(
	content: Extract<OfficeFileContent, { kind: "document" }>,
): {
	body: Extract<OsOutputContent, { kind: "document" }>;
	comments: ImportedWordComment[];
} | null {
	const revisions = content.wordRevisions;
	if (typeof revisions !== "object" || !revisions.trackedBlocks) return null;
	const comments: ImportedWordComment[] = [];
	const before = wordCopyContent(content, revisions.previousBlocks, comments);
	const after = wordCopyContent(content, content.blocks);
	const tracked = wordCopyContent(content, revisions.trackedBlocks);
	try {
		const doc = documentSchema().nodeFromJSON(tracked.richText);
		doc.check();
		const text = savedText(doc, {});
		const accepted = decideSuggestions(EditorState.create({ doc }).tr, true);
		if (
			!text.suggested ||
			reading(text.richText.content) !== reading(before.richText.content) ||
			reading(accepted.doc.toJSON().content) !== reading(after.richText.content)
		)
			return null;
		// As the create route writes it.
		const body = normalizeOsDocumentInput({ ...before, ...text });
		const lines = passageLinesOf(body.richText).join("\n");
		return {
			body,
			comments: comments.flatMap((comment) => {
				// Spaces at the edges of a line may have moved it a little.
				const near = Math.max(0, comment.start - comment.text.length);
				const start = lines.startsWith(comment.text, comment.start)
					? comment.start
					: lines.indexOf(comment.text, near);
				return start < 0 ? [] : [{ ...comment, start }];
			}),
		};
	} catch {
		return null;
	}
}
