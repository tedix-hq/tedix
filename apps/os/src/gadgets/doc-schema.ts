import {
	Details,
	DetailsContent,
	DetailsSummary,
} from "@tiptap/extension-details";
import { TaskItem, TaskList } from "@tiptap/extension-list";
import { TableKit } from "@tiptap/extension-table";
import { TextAlign } from "@tiptap/extension-text-align";
import { FontFamily, FontSize, TextStyle } from "@tiptap/extension-text-style";
import { getSchema, mergeAttributes, Node } from "@tiptap/core";
import { documentFootnoteLabel } from "@tedix/api-contract/utils/os-document";
import { OS_EDITOR_UNDO_STEPS } from "@tedix/api-contract/utils/os-output-limits";
import type { Schema } from "@tiptap/pm/model";
import StarterKit from "@tiptap/starter-kit";
import { DocumentFormatting } from "../lib/document-formatting";
import {
	createLinkedImage,
	DocumentColor,
	DocumentHighlight,
} from "./doc-engine-extensions";

/** Everything a document can hold. The editor and the workspace's room share it. */
export const documentExtensions = (
	element?: HTMLElement,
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
	FontSize,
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
		types: ["heading", "paragraph"],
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
];

let schema: Schema | undefined;
export const documentSchema = (): Schema =>
	(schema ??= getSchema(documentExtensions()));
