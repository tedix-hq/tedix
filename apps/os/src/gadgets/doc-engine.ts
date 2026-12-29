import { Editor } from "@tiptap/core";
import type { Slice } from "@tiptap/pm/model";
import { Landed, Placeholder } from "./doc-engine-extensions";
import { DocCopy } from "./doc-copy";
import { DocSuggesting } from "./doc-suggest";
import { DocFind } from "./doc-find";
import { cleanPastedHtml, markdownSlice } from "./doc-paste";
import { documentExtensions } from "./doc-schema";

export {
	moveDocumentBlock,
	applyDocumentStyle,
	currentDocumentStyle,
} from "../lib/document-formatting";
export { blocksFromRichText } from "@tedix/api-contract/utils/os-document";
export {
	landedRanges,
	retryLinkedImages,
	showLanded,
} from "./doc-engine-extensions";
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
				"aria-label": "Document writing area",
				"aria-multiline": "true",
			},
		},
		extensions: [
			...documentExtensions(options.element, readImage),
			Placeholder,
			Landed,
			DocFind,
			DocCopy,
			DocSuggesting,
		],
	});
}
