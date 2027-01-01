import {
	Details,
	DetailsContent,
	DetailsSummary,
} from "@tiptap/extension-details";
import { TaskItem, TaskList } from "@tiptap/extension-list";
import { TableKit } from "@tiptap/extension-table";
import { TextAlign } from "@tiptap/extension-text-align";
import { FontFamily, FontSize, TextStyle } from "@tiptap/extension-text-style";
import {
	Extension,
	getSchema,
	Mark,
	mergeAttributes,
	Node,
} from "@tiptap/core";
import { documentFootnoteLabel } from "@tedix/api-contract/utils/os-document";
import { OS_EDITOR_UNDO_STEPS } from "@tedix/api-contract/utils/os-output-limits";
import type { Schema } from "@tiptap/pm/model";
import StarterKit from "@tiptap/starter-kit";
import { allowSuggestions, type BlockSuggestions } from "./suggestion-marks";
import { personColor } from "./person-color";
import { DocumentFormatting } from "./formatting";
import { DocumentColor, DocumentHighlight } from "./colors";
import { createLinkedImage, type ImagePage } from "./images";

const suggestionMark = (name: string, tag: string, was = {}) =>
	Mark.create({
		name,
		// Text typed beside a suggestion is not part of it.
		inclusive: false,
		// It surrounds the text's own formatting.
		priority: 2000,
		addAttributes: () => ({
			by: {
				default: "",
				renderHTML: ({ by }) => ({ style: `--who:${personColor(by)}` }),
			},
			name: { default: "", rendered: false },
			at: { default: "", rendered: false },
			...was,
		}),
		renderHTML: ({ HTMLAttributes }) => [
			tag,
			{ ...HTMLAttributes, class: name },
			0,
		],
	});

/** Pasted text may name its size in points; every size here is in pixels. */
const PixelFontSize = FontSize.extend({
	addGlobalAttributes() {
		return this.parent!().map(({ types, attributes }) => ({
			types,
			attributes: {
				fontSize: {
					...attributes.fontSize,
					parseHTML: (element) => {
						const [, size, unit] =
							/^([\d.]+)(px|pt)$/.exec(element.style.fontSize) ?? [];
						return size
							? `${Math.round(Number(size) * (unit === "pt" ? 400 / 3 : 100)) / 100}px`
							: null;
					},
				},
			},
		}));
	},
});

/** Raised or lowered text. It is never both at once. */
const raisedMark = (name: string, tag: string, align: string) =>
	Mark.create({
		name,
		excludes: "superscript subscript",
		parseHTML: () => [{ tag }, { style: `vertical-align=${align}` }],
		renderHTML: () => [tag, 0],
	});

/** Suggested changes; see `../collab/doc-suggestions`. */
const Suggestions = Extension.create({
	name: "suggestions",
	addExtensions: () => [
		suggestionMark("suggestInsert", "ins"),
		suggestionMark("suggestDelete", "del"),
		suggestionMark("suggestFormat", "span", {
			was: { default: "[]", rendered: false },
		}),
	],
	addGlobalAttributes: () => [
		{
			types: [
				"paragraph",
				"heading",
				"codeBlock",
				"detailsSummary",
				"details",
				"table",
				"tableRow",
				"tableCell",
				"tableHeader",
				"horizontalRule",
				"pageBreak",
				"tableOfContents",
				"workspaceFile",
				"image",
			],
			attributes: {
				suggest: {
					default: null,
					keepOnSplit: false,
					parseHTML: () => null,
					renderHTML: ({ suggest }: { suggest?: BlockSuggestions | null }) =>
						suggest
							? {
									"data-suggest": Object.keys(suggest).join(" "),
									style: `--who:${personColor((suggest.delete ?? suggest.insert ?? suggest.format)!.by)}`,
								}
							: {},
				},
			},
		},
	],
	onBeforeCreate() {
		allowSuggestions(this.editor.schema);
	},
});

/** Everything a document can hold. The editor and the workspace's room share it. */
export const documentExtensions = (
	element?: ImagePage,
	readImage?: (url: string) => Promise<string>,
) => [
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
	TextStyle,
	FontFamily,
	PixelFontSize,
	raisedMark("superscript", "sup", "super"),
	raisedMark("subscript", "sub", "sub"),
	DocumentColor,
	DocumentHighlight,
	createLinkedImage(element, readImage),
	createLinkedImage(element, readImage, true),
	Node.create({
		name: "footnoteReference",
		group: "inline",
		inline: true,
		atom: true,
		addAttributes: () => ({
			text: {
				default: "",
				parseHTML: (element) => element.getAttribute("data-doc-footnote"),
				renderHTML: ({ text }) => ({ "data-doc-footnote": text }),
			},
		}),
		parseHTML: () => [{ tag: "span[data-doc-footnote]" }],
		renderHTML: ({ node, HTMLAttributes }) => [
			"span",
			{ ...HTMLAttributes, contenteditable: "false" },
			documentFootnoteLabel(node.attrs.text),
		],
		renderText: ({ node }) => documentFootnoteLabel(node.attrs.text),
	}),
	TextAlign.configure({
		types: ["heading", "paragraph", "image"],
		alignments: ["left", "center", "right", "justify"],
	}),
	Node.create({
		name: "pageBreak",
		group: "block",
		atom: true,
		parseHTML: () => [{ tag: "div[data-doc-page-break]" }],
		renderHTML: () => [
			"div",
			{
				"data-doc-page-break": "",
				role: "separator",
				"aria-label": "Page break",
			},
		],
	}),
	Node.create({
		// It holds nothing: whoever shows it lists the headings as they are.
		name: "tableOfContents",
		group: "block",
		atom: true,
		draggable: true,
		parseHTML: () => [{ tag: "nav[data-doc-contents]" }],
		renderHTML: ({ HTMLAttributes }) => [
			"nav",
			mergeAttributes(HTMLAttributes, {
				"data-doc-contents": "",
				"aria-label": "Table of contents",
			}),
		],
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
			name: {
				default: null,
				parseHTML: (element) => element.dataset.fileName,
				renderHTML: (attrs) => ({ "data-file-name": attrs.name }),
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
	Suggestions,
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
];

let schema: Schema | undefined;
export const documentSchema = (): Schema =>
	(schema ??= allowSuggestions(getSchema(documentExtensions())));
