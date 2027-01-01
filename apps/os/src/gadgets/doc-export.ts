import { germanCopy } from "@/shared/os-copy-de";
import {
	documentFields,
	readableDocument,
} from "@tedix/api-contract/utils/os-document-template";
import { listOutputImageSources } from "@tedix/api-contract/utils/os-output-assets";
import { wordExportCommentNotice } from "../lib/word-export-comment-notice";
import type { WordExportCommentCounts } from "@tedix/api-contract/schemas/os-output-comments";
import { savedText } from "@tedix/document-model/saved";
import { hasSuggestions } from "@tedix/document-model/suggestion-marks";
import { richTextToMarkdown } from "../lib/rich-text-markdown";
import type { DocClientBridge } from "./doc-client-types";
import type { Editor } from "./doc-engine";
import { editorChrome } from "./editor-locale";

export function createDocExport(context: {
	root: HTMLElement;
	bridge: DocClientBridge;
	slot: string;
	editor: Editor | undefined;
	loaded:
		| { output: { title: string }; revision: { revision: number } }
		| undefined;
	available: boolean;
	destroyed: boolean;
	dirty: boolean;
	visitor: boolean;
	beforePdf: () => Promise<boolean>;
	save: (asked?: boolean) => Promise<void>;
	say: (text: string, error?: boolean) => void;
	reason: (error: unknown, fallback: string) => string;
}) {
	const { root, bridge, slot, visitor, save, say, reason } = context;
	const wordChoice = document.createElement("dialog");
	wordChoice.className = "doc-export-dialog";
	wordChoice.setAttribute("aria-labelledby", "doc-word-export-title");
	wordChoice.innerHTML = editorChrome(
		`<h2 id="doc-word-export-title">Before Word export</h2>
		<p>This document has open suggestions. Tracked changes include the suggested edits and reviewer names.</p>
		<form method="dialog"><div class="doc-dialog-actions"><button value="cancel">Cancel</button>
		<button value="clean">Without suggestions</button><button value="tracked">With tracked changes</button></div></form>`,
		{
			"Before Word export": "Vor dem Word-Export",
			"This document has open suggestions. Tracked changes include the suggested edits and reviewer names.":
				"Dieses Dokument enthält offene Vorschläge. Nachverfolgte Änderungen enthalten die vorgeschlagenen Änderungen und die Namen der Prüfenden.",
			Cancel: "Abbrechen",
			"Without suggestions": "Ohne Vorschläge",
			"With tracked changes": "Mit nachverfolgten Änderungen",
		},
	);
	root.append(wordChoice);
	async function exportAs(
		format: string,
		name: string,
		options: { revisionHeader?: boolean; includeComments?: boolean } = {},
	) {
		if (!context.loaded || !context.available || wordChoice.open) return;
		const emptyFields = () => {
			if (!context.editor) return "";
			const names = documentFields(savedText(context.editor.state.doc, {}));
			return names.length
				? ` Still empty: ${names.map(({ name }) => name).join(", ")}.`
				: "";
		};
		try {
			if (format === "pdf" && !(await context.beforePdf())) return;
			if (context.destroyed || !context.available) return;
			await save(false);
			if (context.destroyed || !context.available) return;
			const expectedRevision = context.loaded.revision.revision;
			let includeSuggestions = false;
			if (
				format === "docx" &&
				context.editor &&
				hasSuggestions(context.editor.state.doc)
			) {
				if (wordChoice.open) return;
				wordChoice.returnValue = "cancel";
				wordChoice.showModal();
				await new Promise<void>((resolve) =>
					wordChoice.addEventListener("close", () => resolve(), { once: true }),
				);
				if (context.destroyed || !context.available) return;
				if (wordChoice.returnValue === "cancel") return;
				includeSuggestions = wordChoice.returnValue === "tracked";
			}
			if (format === "pdf") {
				if (context.dirty) {
					say("Save your changes before previewing pages.", true);
					return;
				}
				say("Preparing page preview…");
			}
			if (format === "md") {
				// The text itself: Markdown has no way to show suggestions.
				const { richText } = readableDocument(
					savedText(context.editor!.state.doc, {}),
				);
				// Fetch each stored picture once, even if it appears more than once.
				const stored = new Map<string, string>();
				for (const src of listOutputImageSources(
					{ kind: "document", richText },
					(source) => source.startsWith("tedix-asset:"),
				))
					stored.set(src, "");
				await Promise.all(
					[...stored.keys()].map((url) =>
						bridge
							.call<{ dataUrl: string }>("outputs.image", { slot, url })
							.then(
								(image) => stored.set(url, image.dataUrl),
								() => undefined,
							),
					),
				);
				let unembeddedPictures = 0;
				const text = richTextToMarkdown(richText, (source) => {
					const dataUrl = stored.get(source);
					if (dataUrl) return dataUrl;
					if (stored.has(source)) unembeddedPictures++;
					return source;
				});
				await bridge.call("app.download", {
					filename:
						(context.loaded.output.title || "Document").replace(
							/[\\/:*?"<>|]/g,
							"_",
						) + ".md",
					mimeType: "text/markdown",
					text,
				});
				const pictureNotice =
					unembeddedPictures === 1
						? " 1 picture couldn't be embedded; its original link was kept."
						: unembeddedPictures > 1
							? ` ${unembeddedPictures} pictures couldn't be embedded; their original links were kept.`
							: "";
				say(
					`Exported as ${name}.${emptyFields()}${pictureNotice} Colours, sizes and alignment are not part of Markdown.`,
				);
				return;
			}
			const result = await bridge.call<
				| { commentCounts?: WordExportCommentCounts; previewed?: boolean }
				| undefined
			>("app.exportOutput", {
				slot,
				format,
				...options,
				...(format === "docx" ? { includeSuggestions } : {}),
				expectedRevision,
			});
			if (result?.previewed) {
				say("Page preview ready.");
				return;
			}
			say(
				`Exported as ${name}.${emptyFields()}${context.dirty ? " Your newest changes are not in it yet." : ""}${result?.commentCounts ? ` ${wordExportCommentNotice(result.commentCounts)}` : ""}`,
			);
		} catch (error) {
			say(reason(error, "Export failed"), true);
		}
	}
	const exports = (
		[
			["md", "Markdown"],
			["docx", "Word"],
			[
				"docx",
				germanCopy("Word with comments", "Word mit Kommentaren"),
				{ includeComments: true },
			],
			["pdf", "PDF"],
			["pdf", "PDF with title and revision", { revisionHeader: true }],
			["html", "HTML"],
			["png", "PNG"],
		] as const
	).filter(([format]) => !visitor || format === "md");
	return {
		exportAs,
		exports,
		stop() {
			if (wordChoice.open) wordChoice.close();
			wordChoice.remove();
		},
	};
}
