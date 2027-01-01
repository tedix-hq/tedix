import { germanCopy } from "@/shared/os-copy-de";
import { Editor } from "@tiptap/core";
import type { Slice } from "@tiptap/pm/model";
import { Landed, Placeholder } from "./doc-engine-extensions";
import { DocContents } from "./doc-contents";
import { DocCopy } from "./doc-copy";
import { DocSuggesting } from "./doc-suggest";
import { DocPictures } from "./doc-pictures";
import { DocTaskProgress } from "./doc-task-progress";
import { DocFind } from "./doc-find";
import { cleanPastedHtml, markdownSlice } from "./doc-paste";
import { documentExtensions } from "@tedix/document-model/schema";

export {
	applyDocumentStyle,
	currentDocumentStyle,
} from "@tedix/document-model/formatting";
export { blocksFromRichText } from "@tedix/api-contract/utils/os-document";
export { landedRanges, showLanded } from "./doc-engine-extensions";
export type { Editor };

export function createDocEngine(options: {
	element: HTMLElement;
	editable: boolean;
	onUpdate: () => void;
	readImage?: (url: string) => Promise<string>;
}) {
	const { readImage, ...editorOptions } = options;
	return new Editor({
		...editorOptions,
		content: { type: "doc", content: [{ type: "paragraph" }] },
		editorProps: {
			scrollMargin: 64,
			transformPastedHTML: cleanPastedHtml,
			// "Paste without formatting" keeps the characters as they are.
			clipboardTextParser: (text, _context, plain, view) =>
				(plain ? null : markdownSlice(text, view.state.schema)) as Slice,
			attributes: {
				role: "textbox",
				"aria-label": germanCopy(
					"Document writing area",
					"Dokument bearbeiten",
				),
				"aria-multiline": "true",
			},
		},
		extensions: [
			...documentExtensions(options.element, readImage),
			Placeholder,
			Landed,
			DocFind,
			DocCopy,
			DocTaskProgress,
			DocContents,
			DocPictures,
			DocSuggesting,
		],
	});
}
