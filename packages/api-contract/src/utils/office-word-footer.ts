import { WORD_FOOTER_BOOKMARK } from "./office-file-format";
import { emptyWordField } from "./office-word-field";
import {
	attr,
	childElements,
	firstChild,
	firstDescendant,
	localName,
	parseXml,
	relationshipId,
	type relationships,
	xmlText,
	type XmlElement,
} from "./office-xml";
import type { ZipReader } from "./office-zip";
import { writtenField } from "./os-document-template";

export function wordFlag(element: XmlElement | undefined) {
	return !!element && !/^(0|false|off)$/i.test(attr(element, "val") ?? "");
}

export function isMovedFooter(paragraph: XmlElement) {
	return childElements(paragraph, "bookmarkStart").some(
		(node) => attr(node, "name") === WORD_FOOTER_BOOKMARK,
	);
}

export async function readWordPagePart(
	zip: ZipReader,
	part: { type: string; target: string } | undefined,
	kind: "header" | "footer",
) {
	if (!part?.type.endsWith(`/${kind}`)) return;
	const xml = await zip.text(part.target);
	return xml
		? firstChild(parseXml(xml), kind === "footer" ? "ftr" : "hdr")
		: undefined;
}

export type PageTextContext = {
	paragraph?: XmlElement;
	cell?: number;
	hidden?: boolean;
};

// Both Word field encodings contain a cached result. Don't turn it into text.
export function readPageText(
	root: XmlElement,
	header?: {
		picture(node: XmlElement, context: PageTextContext): boolean;
		hidden(run: XmlElement, paragraph?: XmlElement): boolean;
	},
) {
	let text = "",
		instruction = "",
		depth = 0,
		pageNumbers = false,
		totals = false,
		simplified = false;
	// Keep the field name intact while normalizing spaces in the rest of the line.
	const placeholders: string[] = [];
	function field(code: string) {
		const name = code.trim().split(/\s/)[0]?.toUpperCase();
		if (name === "PAGE") {
			pageNumbers = true;
			text += "\u0000";
		} else if (name === "NUMPAGES" || name === "SECTIONPAGES") {
			totals = true;
			text += "\u0001";
		} else simplified = true;
	}
	function walk(node: XmlElement, context: PageTextContext) {
		const tag = localName(node.name);
		if (header && tag === "tr") {
			const properties = firstChild(node, "trPr");
			if (wordFlag(properties && firstChild(properties, "hidden"))) return;
		}
		if (header && tag === "p") {
			if (isMovedFooter(node)) return;
			context = { ...context, paragraph: node };
		}
		if (tag === "fldChar") {
			const kind = attr(node, "fldCharType");
			if (kind === "begin") {
				if (depth++ === 0) instruction = "";
			}
			if (kind === "end" && depth && --depth === 0) field(instruction);
			return;
		}
		if (tag === "instrText") {
			if (depth === 1) instruction += xmlText(node);
			return;
		}
		if (tag === "fldSimple") {
			if (!depth && !context.hidden) field(attr(node, "instr") ?? "");
			return;
		}
		if (tag === "sdt" && !depth && !context.hidden) {
			const placeholder = emptyWordField(node);
			if (placeholder) {
				text += `\u0002${placeholders.push(writtenField(placeholder))}\u0002`;
				return;
			}
		}
		if (header && (tag === "drawing" || tag === "pict")) {
			if (!depth && !context.hidden && header.picture(node, context)) {
				const textBox = firstDescendant(node, "txbxContent");
				if (textBox) walk(textBox, context);
			}
			return;
		}
		if (
			["object", "del", "moveFrom", "drawing", "pict"].includes(tag) ||
			(!header && tag === "tbl")
		) {
			if (header && (tag === "del" || tag === "moveFrom")) return;
			simplified = true;
			return;
		}
		if (tag === "r") {
			const properties = firstChild(node, "rPr");
			if (header) {
				// Hidden runs can still frame a field whose cached result is visible.
				context = {
					...context,
					hidden: header.hidden(node, context.paragraph),
				};
			} else if (wordFlag(properties && firstChild(properties, "vanish"))) {
				simplified = true;
				return;
			}
		}
		if (tag === "t") {
			if (!depth && !context.hidden) text += xmlText(node);
			return;
		}
		if (!context.hidden) {
			if (tag === "tab") text += " ";
			if (tag === "br" || tag === "p" || (header && tag === "cr"))
				text += header ? "\n" : " ";
		}
		const children = childElements(node);
		if (header && tag === "AlternateContent") {
			const choice = firstChild(node, "Choice") ?? firstChild(node, "Fallback");
			if (choice) walk(choice, context);
			return;
		}
		let cell = 0;
		for (const child of children) {
			walk(
				child,
				header && tag === "tr" && localName(child.name) === "tc"
					? { ...context, cell: cell++ }
					: context,
			);
		}
	}
	walk(root, {});
	const cleanLine = (text: string) =>
		text
			.replace(/(?:\bpage\s*)?\u0000(?:\s*(?:of|\/)\s*\u0001)?/gi, " ")
			.replace(/\bpage\s*\u0001/gi, " ")
			.replace(/\u0001/g, " ")
			.replace(/\s+/g, " ")
			.trim()
			.replace(
				/\u0002(\d+)\u0002/g,
				(_, index: string) => placeholders[Number(index) - 1] ?? "",
			);
	return {
		lines: (header ? text.split(/\r?\n/) : [text])
			.map(cleanLine)
			.filter(Boolean),
		pageNumbers,
		totals,
		simplified: simplified || depth !== 0,
	};
}

function readFooter(root: XmlElement) {
	const { lines, ...fields } = readPageText(root);
	const line = lines[0] ?? "";
	return {
		...fields,
		footer: line.slice(0, 200).toWellFormed(),
		simplified: fields.simplified || line.length > 200,
	};
}

export async function wordFooter(
	body: XmlElement,
	zip: ZipReader,
	rels: ReturnType<typeof relationships>,
) {
	const section = firstChild(body, "sectPr");
	if (!section) return;
	const refs = childElements(section, "footerReference");
	const read = (id: string | undefined, kind: "header" | "footer") =>
		readWordPagePart(zip, rels.get(id ?? ""), kind);
	const footerId = (type: string) => {
		const ref = refs.find((node) => attr(node, "type") === type);
		return ref && relationshipId(ref);
	};
	const root = await read(footerId("default"), "footer");
	if (!root) return;
	const main = readFooter(root);
	const headerRef = childElements(section, "headerReference").find(
		(node) => attr(node, "type") === "default",
	);
	const headerId = headerRef && relationshipId(headerRef);
	const header = !main.footer && (await read(headerId, "header"));
	const moved = header && childElements(header, "p").find(isMovedFooter);
	const recovered = moved ? readFooter(moved) : undefined;
	const footer = main.footer || recovered?.footer;
	const different = wordFlag(firstChild(section, "titlePg"));
	const firstRoot = different
		? await read(footerId("first"), "footer")
		: undefined;
	const first = different ? firstRoot && readFooter(firstRoot) : main;
	const firstChanged = Boolean(
		first?.footer ||
		Boolean(first?.pageNumbers) !== main.pageNumbers ||
		first?.simplified,
	);
	const appearance =
		footer || main.pageNumbers
			? {
					...(footer ? { footer } : {}),
					...(main.pageNumbers ? { pageNumbers: true } : {}),
				}
			: undefined;
	return {
		appearance,
		recoveredHeader:
			recovered &&
			!recovered.simplified &&
			header &&
			childElements(header).length === 1
				? headerId
				: undefined,
		losses: {
			footers: 0,
			...(main.totals || first?.totals ? { pageTotals: 1 } : {}),
			...(firstChanged ? { firstPageFooter: 1 } : {}),
			...(main.simplified ||
			refs.some((ref) => attr(ref, "type") === "even") ||
			firstDescendant(body, "sectPr") !== section ||
			firstChild(section, "pgNumType")
				? { footerLayout: 1 }
				: {}),
		},
	};
}
