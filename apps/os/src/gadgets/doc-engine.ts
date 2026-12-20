import { OS_EDITOR_UNDO_STEPS } from "@tedix/api-contract/utils/os-output-limits";
import { Editor, Node, mergeAttributes } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { TableKit } from "@tiptap/extension-table";
import { TaskList, TaskItem } from "@tiptap/extension-list";
import {
	Details,
	DetailsSummary,
	DetailsContent,
} from "@tiptap/extension-details";
import { TextAlign } from "@tiptap/extension-text-align";
import { FontFamily, FontSize, TextStyle } from "@tiptap/extension-text-style";
import { DocumentFormatting } from "../lib/document-formatting";
import {
	createLinkedImage,
	DocumentColor,
	DocumentHighlight,
	Landed,
	Placeholder,
} from "./doc-engine-extensions";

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
	type LandedRange,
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
			attributes: {
				role: "textbox",
				"aria-label": "Document writing area",
				"aria-multiline": "true",
			},
		},
		extensions: [
			StarterKit.configure({
				link: { openOnClick: false, autolink: true },
				undoRedo: { depth: OS_EDITOR_UNDO_STEPS },
			}),
			TableKit.configure({ table: { resizable: true } }),
			TaskList,
			TaskItem.configure({ nested: true }),
			Details.configure({ persist: true }),
			DetailsSummary,
			DetailsContent,
			DocumentFormatting,
			Placeholder,
			Landed,
			TextStyle,
			FontFamily,
			FontSize,
			DocumentColor,
			DocumentHighlight,
			createLinkedImage(options.element, readImage),
			TextAlign.configure({
				types: ["heading", "paragraph"],
				alignments: ["left", "center", "right", "justify"],
			}),
			Node.create({
				name: "workspaceFile",
				group: "block",
				atom: true,
				draggable: true,
				addAttributes: () => ({
					workspaceId: {
						default: null,
						parseHTML: (element) => element.dataset.workspaceId,
						renderHTML: (attrs) => ({ "data-workspace-id": attrs.workspaceId }),
					},
					resourceId: {
						default: null,
						parseHTML: (element) => element.dataset.resourceId,
						renderHTML: (attrs) => ({ "data-resource-id": attrs.resourceId }),
					},
				}),
				parseHTML: () => [{ tag: "div[data-doc-workspace-file]" }],
				renderHTML: ({ HTMLAttributes }) => [
					"div",
					mergeAttributes(HTMLAttributes, {
						"data-doc-workspace-file": "",
						contenteditable: "false",
					}),
					"Workspace file",
				],
			}),
			Node.create({
				name: "callout",
				group: "block",
				content: "block+",
				defining: true,
				parseHTML: () => [{ tag: 'aside[data-type="callout"]' }],
				renderHTML: ({ HTMLAttributes }) => [
					"aside",
					mergeAttributes(HTMLAttributes, { "data-type": "callout" }),
					0,
				],
			}),
		],
	});
}
