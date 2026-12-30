/**
 * `.docx` (WordprocessingML) written straight from a document output's content
 * model.
 *
 * The document body has two shapes and they are not equivalent: `richText` is
 * the interactive Tiptap body an author actually edited, and `blocks` is its
 * stable semantic projection. The rich body is used when it is present, so
 * inline bold/italic/underline/strike/code survive the export; `blocks` is the
 * fallback for headless and agent-authored documents that never grew one.
 */

import type { OsOutputCommentThread } from "@tedix/api-contract/schemas/os-output-comments";
import type { OsRichTextNode } from "@tedix/api-contract/schemas/os-output-document";
import { richTextFromBlocks } from "@tedix/api-contract/utils/os-document";
import { documentContents } from "@tedix/api-contract/utils/os-document-contents";
import { readableDocument } from "@tedix/api-contract/utils/os-document-template";
import { commentParts } from "./docx-comments";
import { wordChanges } from "./docx-changes";
import { paragraphXml, richTextParagraphs } from "./docx-blocks";
import { FIELD_MARK, inlineRuns, runXml } from "./docx-inline";
import {
	type DocumentAssets,
	type DocumentContent,
	REL_NS,
	WORD_NS,
} from "./docx-package-types";
import { pageParts, pageSize } from "./docx-page";
import { numberingXml, stylesXml } from "./docx-styles";
import { createZip, relationships, xmlPart } from "./zip";

/** Empty fields as their names, marked so that each becomes a Word field. */
const withWordFields = (content: OsRichTextNode[]) =>
	readableDocument(
		{ richText: { type: "doc", content } },
		{
			mark: ({ kind }, source) => ({
				type: FIELD_MARK,
				attrs: { kind, source },
			}),
		},
	).richText.content;

/** Build the `.docx` bytes for a document output's current revision. */
export async function buildDocx(
	content: DocumentContent,
	title: string,
	threads?: readonly OsOutputCommentThread[],
) {
	const size = pageSize(content.appearance);
	const assets: DocumentAssets = {
		checkboxCount: 0,
		links: [],
		images: [],
		orderedLists: [],
		footnotes: [],
		contents: new Map(),
		textWidth: size.width - size.left - size.right,
		changes: new Map(),
		changeCount: 0,
	};
	const source = content.richText ?? richTextFromBlocks(content.blocks);
	const text = withWordFields(source.content);
	let rich = text;
	if (content.suggested) {
		// Loaded when needed: most documents have no open suggestions.
		const { withOpenSuggestions } = await import("@tedix/document-model/saved");
		rich = withWordFields(withOpenSuggestions(content).content);
		assets.changes = wordChanges(rich);
	}
	const comments = threads && commentParts(source, rich, threads, assets);
	assets.commentBoundaries = comments?.boundaries;
	assets.contents = documentContents(rich);
	const body = rich.flatMap((node, index) =>
		richTextParagraphs(
			node,
			assets,
			rich[index + 1]?.attrs?.caption ? { keepNext: true } : {},
		),
	);
	const first = text[0];
	// A letterhead opens the page itself, and a title is not given twice.
	const opensWithTitle =
		first?.type === "heading" &&
		(first.content ?? [])
			.map((node) => node.text ?? "")
			.join("")
			.trim() === title.trim();
	const heading =
		content.includeTitleInWordExport === false ||
		content.appearance?.look ||
		opensWithTitle
			? ""
			: paragraphXml(runXml(title), {
					// The table of contents lists headings, not the title.
					style: assets.contents.size ? "Title" : "Heading1",
				});
	const footer = content.appearance?.footer;
	const footerRuns = footer
		? inlineRuns(
				withWordFields([
					{ type: "paragraph", content: [{ type: "text", text: footer }] },
				])[0]?.content,
				assets,
			)
		: "";
	const { sectionXml, parts, links, contentTypes } = pageParts(
		content.appearance,
		size,
		footerRuns,
	);
	const document =
		`<w:document xmlns:w="${WORD_NS}" xmlns:r="${REL_NS}" xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" mc:Ignorable="w14" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><w:body>` +
		heading +
		(body.length > 0 ? body.join("") : paragraphXml("")) +
		sectionXml +
		"</w:body></w:document>";

	const footnotes = assets.footnotes.length
		? xmlPart(
				"word/footnotes.xml",
				`<w:footnotes xmlns:w="${WORD_NS}">` +
					assets.footnotes
						.map((text, index) => {
							const marker =
								'<w:r><w:rPr><w:vertAlign w:val="superscript"/></w:rPr><w:footnoteRef/></w:r>';
							return `<w:footnote w:id="${index + 1}">${paragraphXml(marker + runXml(text))}</w:footnote>`;
						})
						.join("") +
					"</w:footnotes>",
			)
		: undefined;

	const bytes = await createZip([
		xmlPart(
			"[Content_Types].xml",
			'<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
				'<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
				'<Default Extension="xml" ContentType="application/xml"/>' +
				["png", "jpeg", "gif"]
					.map(
						(ext) => `<Default Extension="${ext}" ContentType="image/${ext}"/>`,
					)
					.join("") +
				'<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
				'<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>' +
				'<Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>' +
				(footnotes
					? '<Override PartName="/word/footnotes.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footnotes+xml"/>'
					: "") +
				(comments?.contentTypes ?? "") +
				contentTypes +
				"</Types>",
		),
		xmlPart(
			"_rels/.rels",
			relationships([
				{
					id: "rId1",
					type: `${REL_NS}/officeDocument`,
					target: "word/document.xml",
				},
			]),
		),
		xmlPart("word/document.xml", document),
		xmlPart(
			"word/_rels/document.xml.rels",
			relationships([
				{ id: "rId1", type: `${REL_NS}/styles`, target: "styles.xml" },
				{ id: "rId2", type: `${REL_NS}/numbering`, target: "numbering.xml" },
				...(footnotes
					? [
							{
								id: "rId3",
								type: `${REL_NS}/footnotes`,
								target: "footnotes.xml",
							},
						]
					: []),
				...(comments?.links ?? []),
				...links,
				...assets.links,
			]),
		),
		xmlPart("word/styles.xml", stylesXml(content)),
		xmlPart("word/numbering.xml", numberingXml(assets.orderedLists)),
		...(footnotes ? [footnotes] : []),
		...(comments?.parts ?? []),
		...parts,
		...assets.images,
	]);
	return { bytes, commentCounts: comments?.counts };
}
