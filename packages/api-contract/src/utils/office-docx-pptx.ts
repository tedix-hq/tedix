import type {
	OFFICE_READ_LIMITS,
	OfficeDocumentBlock,
	OfficeFileContent,
	OfficeSlide,
} from "./office-file-read";
import {
	attr,
	childElements,
	descendants,
	firstChild,
	folder,
	localName,
	parseXml,
	relationshipId,
	relationships,
	relsPath,
	type XmlElement,
} from "./office-xml";
import type { ZipReader } from "./office-zip";

function paragraphText(paragraph: XmlElement): string {
	let text = "";
	const walk = (element: XmlElement) => {
		for (const child of element.children) {
			if (typeof child === "string") continue;
			const local = localName(child.name);
			if (local === "t") text += textOf(child);
			else if (local === "tab") text += "\t";
			else if (local === "br" || local === "cr") text += "\n";
			else if (local === "del" || local === "instrText" || local === "pPr")
				continue;
			else walk(child);
		}
	};
	walk(paragraph);
	return text;
}

function textOf(element: XmlElement): string {
	return element.children
		.map((child) => (typeof child === "string" ? child : textOf(child)))
		.join("");
}

async function headingStyles(zip: ZipReader) {
	const levels = new Map<string, number>();
	const xml = await zip.text("word/styles.xml");
	if (!xml) return levels;
	for (const style of descendants(parseXml(xml), "style")) {
		const id = attr(style, "styleId");
		if (!id) continue;
		const name = attr(firstChild(style, "name") ?? style, "val") ?? "";
		const outline = [...descendants(style, "outlineLvl")][0];
		const match = /^heading\s*(\d)$/i.exec(name);
		if (/^title$/i.test(name)) levels.set(id, 1);
		else if (match) levels.set(id, Number(match[1]));
		else if (outline) levels.set(id, Number(attr(outline, "val") ?? 0) + 1);
	}
	return levels;
}

function headingLevel(
	paragraph: XmlElement,
	styles: Map<string, number>,
): number | null {
	const properties = firstChild(paragraph, "pPr");
	if (!properties) return null;
	const outline = firstChild(properties, "outlineLvl");
	if (outline) {
		const level = Number(attr(outline, "val"));
		if (Number.isInteger(level) && level < 9) return level + 1;
	}
	const style = attr(firstChild(properties, "pStyle") ?? properties, "val");
	if (!style) return null;
	const known = styles.get(style);
	if (known) return known;
	const match = /^heading(\d)$/i.exec(style);
	if (match) return Number(match[1]);
	return /^title$/i.test(style) ? 1 : null;
}

export async function readDocx(
	zip: ZipReader,
	limits: Pick<typeof OFFICE_READ_LIMITS, "blocks">,
): Promise<OfficeFileContent> {
	const xml = await zip.text("word/document.xml");
	if (!xml) throw new Error("This file is not a readable Word document.");
	const styles = await headingStyles(zip);
	const body = [...descendants(parseXml(xml), "body")][0];
	const blocks: OfficeDocumentBlock[] = [];
	let truncated = false;
	const push = (block: OfficeDocumentBlock) => {
		if (blocks.length >= limits.blocks) truncated = true;
		else blocks.push(block);
	};
	const walk = (element: XmlElement) => {
		for (const child of childElements(element)) {
			const local = localName(child.name);
			if (local === "p") {
				const text = paragraphText(child).trim();
				if (!text) continue;
				const level = headingLevel(child, styles);
				const list = child.children.some(
					(node) =>
						typeof node !== "string" &&
						localName(node.name) === "pPr" &&
						firstChild(node, "numPr"),
				);
				push(
					level
						? {
								type: "heading",
								level: Math.min(4, Math.max(1, level)) as 1 | 2 | 3 | 4,
								text,
							}
						: { type: "paragraph", text: list ? `• ${text}` : text },
				);
			} else if (local === "tbl") {
				const rows = childElements(child, "tr").map((row) =>
					childElements(row, "tc").map((cell) =>
						[...descendants(cell, "p")]
							.map((paragraph) => paragraphText(paragraph).trim())
							.filter(Boolean)
							.join("\n"),
					),
				);
				if (rows.some((row) => row.some(Boolean)))
					push({ type: "table", rows });
			} else if (local !== "sectPr") walk(child);
		}
	};
	if (body) walk(body);
	return { kind: "document", format: "docx", truncated, blocks };
}

// ---------------------------------------------------------------------------
// PPTX

function shapeParagraphs(shape: XmlElement) {
	return [...descendants(shape, "p")]
		.map((paragraph) => paragraphText(paragraph).trim())
		.filter(Boolean);
}

function placeholderType(shape: XmlElement) {
	for (const placeholder of descendants(shape, "ph"))
		return attr(placeholder, "type") ?? "body";
	return null;
}

export async function readPptx(
	zip: ZipReader,
	limits: Pick<typeof OFFICE_READ_LIMITS, "slides">,
): Promise<OfficeFileContent> {
	const presentationXml = await zip.text("ppt/presentation.xml");
	if (!presentationXml)
		throw new Error("This file is not a readable presentation.");
	const rels = relationships(
		await zip.text("ppt/_rels/presentation.xml.rels"),
		"ppt/",
	);
	const slides: OfficeSlide[] = [];
	let truncated = false;
	for (const id of descendants(parseXml(presentationXml), "sldId")) {
		if (slides.length >= limits.slides) {
			truncated = true;
			break;
		}
		const part = rels.get(relationshipId(id) ?? "")?.target;
		const xml = part ? await zip.text(part) : null;
		if (!part || xml === null) continue;
		let title = "";
		const text: string[] = [];
		const tree = parseXml(xml);
		for (const shape of descendants(tree, "sp")) {
			const type = placeholderType(shape);
			const lines = shapeParagraphs(shape);
			if (!title && (type === "title" || type === "ctrTitle"))
				title = lines.join(" ");
			else if (type !== "sldNum" && type !== "dt" && type !== "ftr")
				text.push(...lines);
		}
		for (const frame of descendants(tree, "graphicFrame"))
			for (const row of descendants(frame, "tr"))
				text.push(
					childElements(row, "tc")
						.map((cell) => shapeParagraphs(cell).join(" "))
						.join(" | "),
				);
		const slideRels = relationships(
			await zip.text(relsPath(part)),
			folder(part),
		);
		const notesPart = [...slideRels.values()].find((rel) =>
			rel.type.endsWith("/notesSlide"),
		)?.target;
		const notesXml = notesPart ? await zip.text(notesPart) : null;
		const notes = notesXml
			? [...descendants(parseXml(notesXml), "sp")]
					.filter((shape) => placeholderType(shape) === "body")
					.flatMap(shapeParagraphs)
					.join("\n")
			: "";
		slides.push({ title, text, ...(notes ? { notes } : {}) });
	}
	return { kind: "slides", format: "pptx", truncated, slides };
}
