import type { OsOutputContent } from "@tedix/api-contract/schemas/os-output-content";
import type { OsRichTextNode } from "@tedix/api-contract/schemas/os-output-document";
import type { documentContents } from "@tedix/api-contract/utils/os-document-contents";
import type { CommentBoundaries } from "./docx-comments";
import type { WordChanges } from "./docx-changes";
import type { relationships, ZipEntry } from "./zip";

export type DocumentContent = Extract<OsOutputContent, { kind: "document" }>;

/** State collected while rendering the body for the document and its ZIP parts. */
export interface DocumentAssets {
	checkboxCount: number;
	links: Parameters<typeof relationships>[0];
	images: ZipEntry[];
	orderedLists: Array<{ level: number; start: number }>;
	footnotes: string[];
	/** The headings a table of contents lists, when there is one. */
	contents: ReturnType<typeof documentContents>;
	/** Where the numbers at the right edge of a line end, in twips. */
	textWidth: number;
	/** Tracked changes, and how many are written so far: each has an id. */
	changes: Map<OsRichTextNode, WordChanges>;
	changeCount: number;
	commentBoundaries?: CommentBoundaries;
}

export const WORD_NS =
	"http://schemas.openxmlformats.org/wordprocessingml/2006/main" as const;
export const REL_NS =
	"http://schemas.openxmlformats.org/officeDocument/2006/relationships" as const;
