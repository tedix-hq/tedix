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

// Both Word field encodings contain a cached result. Never turn that result
// into literal footer text, even when the field is not one we understand.
function readFooter(root: XmlElement) {
	let text = "",
		instruction = "",
		depth = 0,
		pageNumbers = false,
		totals = false,
		simplified = false;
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
	function walk(node: XmlElement) {
		const tag = localName(node.name);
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
			if (!depth) field(attr(node, "instr") ?? "");
			return;
		}
		if (["drawing", "pict", "object", "del", "moveFrom", "tbl"].includes(tag)) {
			simplified = true;
			return;
		}
		if (tag === "r") {
			const properties = firstChild(node, "rPr");
			const hidden = properties && firstChild(properties, "vanish");
			if (
				hidden &&
				!["0", "false", "off"].includes(attr(hidden, "val") ?? "")
			) {
				simplified = true;
				return;
			}
		}
		if (tag === "t") {
			if (!depth) text += xmlText(node);
			return;
		}
		if (tag === "tab" || tag === "br" || tag === "p") text += " ";
		for (const child of childElements(node)) walk(child);
	}
	walk(root);
	const line = text
		.replace(/(?:\bpage\s*)?\u0000(?:\s*(?:of|\/)\s*\u0001)?/gi, " ")
		.replace(/\u0001/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	return {
		footer: line.slice(0, 200).toWellFormed(),
		pageNumbers,
		totals,
		simplified: simplified || line.length > 200 || depth !== 0,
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
	async function read(type: string) {
		const ref = refs.find((node) => attr(node, "type") === type);
		if (!ref) return;
		const rel = rels.get(relationshipId(ref) ?? "");
		if (!rel?.type.endsWith("/footer")) return;
		const xml = await zip.text(rel.target);
		const root = xml && firstChild(parseXml(xml), "ftr");
		return root ? readFooter(root) : undefined;
	}
	const main = await read("default");
	if (!main) return;
	const title = firstChild(section, "titlePg");
	const different =
		title && !["0", "false", "off"].includes(attr(title, "val") ?? "");
	const first = different ? await read("first") : main;
	const firstChanged = Boolean(
		first?.footer ||
		Boolean(first?.pageNumbers) !== main.pageNumbers ||
		first?.simplified,
	);
	const appearance =
		main.footer || main.pageNumbers
			? {
					...(main.footer ? { footer: main.footer } : {}),
					...(main.pageNumbers ? { pageNumbers: true } : {}),
				}
			: undefined;
	return {
		appearance,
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
