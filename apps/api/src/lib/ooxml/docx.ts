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

import { richTextFromBlocks } from "@tedix/api-contract/utils/os-document";
import { documentContents } from "@tedix/api-contract/utils/os-document-contents";
import { wordChanges } from "./docx-changes";
import { paragraphXml, richTextParagraphs } from "./docx-blocks";
import { runXml } from "./docx-inline";
import {
	type DocumentAssets,
	type DocumentContent,
	REL_NS,
	WORD_NS,
} from "./docx-package-types";
import { numberingXml, stylesXml } from "./docx-styles";
import { createZip, relationships, xmlPart } from "./zip";

/** Build the `.docx` bytes for a document output's current revision. */
export async function buildDocx(
	content: DocumentContent,
	title: string,
): Promise<Uint8Array> {
	const assets: DocumentAssets = {
		checkboxCount: 0,
		links: [],
		images: [],
		orderedLists: [],
		footnotes: [],
		contents: new Map(),
		textWidth: content.appearance?.wide === true ? 14760 : 10620,
		changes: new Map(),
		changeCount: 0,
	};
	const text = (content.richText ?? richTextFromBlocks(content.blocks)).content;
	let rich = text;
	if (content.suggested) {
		// Loaded when needed: most documents have no open suggestions.
		const { withOpenSuggestions } = await import("@tedix/document-model/saved");
		rich = withOpenSuggestions(content).content;
		assets.changes = wordChanges(rich);
	}
	assets.contents = documentContents(rich);
	const body = rich.flatMap((node, index) =>
		richTextParagraphs(
			node,
			assets,
			rich[index + 1]?.attrs?.caption ? { keepNext: true } : {},
		),
	);
	const first = text[0];
	// A document that opens with its own title does not get it twice.
	const opensWithTitle =
		first?.type === "heading" &&
		(first.content ?? [])
			.map((node) => node.text ?? "")
			.join("")
			.trim() === title.trim();
	const heading =
		content.includeTitleInWordExport === false || opensWithTitle
			? ""
			: paragraphXml(runXml(title), {
					// The table of contents lists headings, not the title.
					style: assets.contents.size ? "Title" : "Heading1",
				});
	const wide = content.appearance?.wide === true;
	const { footer, pageNumbers } = content.appearance ?? {};
	const hasFooter = Boolean(footer || pageNumbers);
	const footerXml = (text = "") =>
		`<w:ftr xmlns:w="${WORD_NS}"><w:p><w:pPr><w:tabs><w:tab w:val="center" w:pos="${wide ? 7380 : 5310}"/><w:tab w:val="right" w:pos="${wide ? 14760 : 10620}"/></w:tabs></w:pPr>` +
		`<w:r><w:tab/></w:r>${text ? runXml(text) : ""}${pageNumbers ? '<w:r><w:tab/></w:r><w:fldSimple w:instr=" PAGE "><w:r><w:t>1</w:t></w:r></w:fldSimple>' : ""}</w:p></w:ftr>`;
	const document =
		`<w:document xmlns:w="${WORD_NS}" xmlns:r="${REL_NS}" xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" mc:Ignorable="w14" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><w:body>` +
		heading +
		(body.length > 0 ? body.join("") : paragraphXml("")) +
		`<w:sectPr>${hasFooter ? '<w:footerReference w:type="default" r:id="rId4"/><w:footerReference w:type="first" r:id="rId5"/>' : ""}<w:pgSz w:w="${wide ? 15840 : 12240}" w:h="${wide ? 12240 : 15840}"${wide ? ' w:orient="landscape"' : ""}/>` +
		`<w:pgMar w:top="810" w:right="${wide ? 540 : 810}" w:bottom="810" w:left="${wide ? 540 : 810}" w:header="720" w:footer="${hasFooter ? 360 : 720}" w:gutter="0"/>${hasFooter ? "<w:titlePg/>" : ""}` +
		"</w:sectPr></w:body></w:document>";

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

	return createZip([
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
				(hasFooter
					? ["footer1", "footer2"]
							.map(
								(name) =>
									`<Override PartName="/word/${name}.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"/>`,
							)
							.join("")
					: "") +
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
				...(hasFooter
					? [
							{ id: "rId4", type: `${REL_NS}/footer`, target: "footer1.xml" },
							{ id: "rId5", type: `${REL_NS}/footer`, target: "footer2.xml" },
						]
					: []),
				...assets.links,
			]),
		),
		xmlPart("word/styles.xml", stylesXml(content)),
		xmlPart("word/numbering.xml", numberingXml(assets.orderedLists)),
		...(footnotes ? [footnotes] : []),
		// The footer text starts on the second page; the number is on every page.
		...(hasFooter
			? [
					xmlPart("word/footer1.xml", footerXml(footer)),
					xmlPart("word/footer2.xml", footerXml()),
				]
			: []),
		...assets.images,
	]);
}
