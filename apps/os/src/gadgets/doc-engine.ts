import { Editor } from "@tiptap/core";
import { Landed, Placeholder } from "./doc-engine-extensions";
import { wordListsToHtml } from "./doc-paste";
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
			transformPastedHTML: wordListsToHtml,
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
		],
	});
}
