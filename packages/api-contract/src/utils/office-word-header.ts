import {
	OS_LETTERHEAD_LOGO_MAX_WIDTH,
	OS_LETTERHEAD_LOGO_MIN_WIDTH,
	OS_LETTERHEAD_MAX_CHARS,
	type OsDocumentAppearance,
} from "../schemas/os-output-document";
import type { officePictureReader } from "./office-pictures";
import { hiddenWordRun, hiddenWordStyles } from "./office-visible";
import {
	readPageText,
	readWordPagePart,
	wordFlag,
	type PageTextContext,
} from "./office-word-footer";
import {
	attr,
	childElements,
	descendants,
	firstChild,
	firstDescendant,
	folder,
	relationshipId,
	relationships,
	relsPath,
	xmlText,
	type XmlElement,
} from "./office-xml";
import type { ZipReader } from "./office-zip";

type Logo = NonNullable<NonNullable<OsDocumentAppearance["look"]>["logo"]>;

function isWatermark(picture: XmlElement) {
	const anchor = firstDescendant(picture, "anchor");
	if (anchor && /^(1|true|on)$/i.test(attr(anchor, "behindDoc") ?? ""))
		return true;
	return ["shape", "docPr"].some((tag) =>
		Array.from(descendants(picture, tag)).some((shape) =>
			["id", "name"].some((key) => /watermark/i.test(attr(shape, key) ?? "")),
		),
	);
}

function logoPosition(
	shape: XmlElement,
	section: XmlElement,
	width: number,
	paragraph?: XmlElement,
	cell?: number,
): Logo["position"] {
	const horizontal = firstDescendant(shape, "positionH");
	const legacyStyle = firstDescendant(shape, "shape");
	const legacyAlign =
		legacyStyle &&
		/(?:^|;)\s*mso-position-horizontal:\s*(left|center|right)\s*(?:;|$)/i
			.exec(attr(legacyStyle, "style") ?? "")?.[1]
			?.toLowerCase();
	const properties = paragraph && firstChild(paragraph, "pPr");
	const justification = properties && firstChild(properties, "jc");
	const aligned = horizontal
		? xmlText(firstChild(horizontal, "align"))
		: legacyAlign;
	if (aligned === "center" || aligned === "right" || aligned === "left")
		return aligned;
	const offset = horizontal && firstChild(horizontal, "posOffset");
	const relative = horizontal && attr(horizontal, "relativeFrom");
	if (
		offset &&
		(relative === "page" || relative === "margin" || relative === "column")
	) {
		const size = firstChild(section, "pgSz");
		const margins = firstChild(section, "pgMar");
		const page = Number(size && attr(size, "w")) || 12240;
		const left = Number(margins && attr(margins, "left"));
		const right = Number(margins && attr(margins, "right"));
		const area =
			relative === "page"
				? page
				: page -
					(Number.isFinite(left) ? left : 1440) -
					(Number.isFinite(right) ? right : 1440);
		const middle = Number(xmlText(offset)) / 635 + width * 7.5;
		if (Number.isFinite(middle))
			return middle > area * 0.6
				? "right"
				: middle < area * 0.4
					? "left"
					: "center";
	}
	if (cell !== undefined && cell > 0) return "right";
	const align = justification && attr(justification, "val");
	return align === "center" || align === "right" ? align : "left";
}

export function wordSections(body: XmlElement) {
	// A paragraph's sectPr ends a section. The body-level one ends the last.
	const sections: XmlElement[] = [];
	for (const paragraph of descendants(body, "p")) {
		const properties = firstChild(paragraph, "pPr");
		const section = properties && firstChild(properties, "sectPr");
		if (section) sections.push(section);
	}
	const last = firstChild(body, "sectPr");
	if (last) sections.push(last);
	return sections;
}

/** Only the header visible on page one can become the document's letterhead. */
export async function wordHeader(
	sections: XmlElement[],
	zip: ZipReader,
	rels: ReturnType<typeof relationships>,
	styles: XmlElement,
	pictures: ReturnType<typeof officePictureReader>,
	recoveredHeader?: string,
) {
	const [first] = sections;
	if (!first) return;
	const refs = sections.flatMap((section) =>
		childElements(section, "headerReference"),
	);
	if (!refs.length) return;
	const type = wordFlag(firstChild(first, "titlePg")) ? "first" : "default";
	const selected = childElements(first, "headerReference").find(
		(ref) => attr(ref, "type") === type,
	);
	const id = selected && relationshipId(selected);
	const omitted = new Set(
		refs.map(relationshipId).filter((ref) => ref && ref !== recoveredHeader),
	);
	const part = id ? rels.get(id) : undefined;
	const root = await readWordPagePart(zip, part, "header").catch(
		() => undefined,
	);
	let watermarks = false;
	let simplified = false;
	let look: OsDocumentAppearance["look"];
	if (root && part) {
		let picture: [XmlElement, PageTextContext] | undefined;
		const styleHides = hiddenWordStyles(styles);
		const text = readPageText(root, {
			hidden(run, paragraph) {
				const properties = paragraph && firstChild(paragraph, "pPr");
				return hiddenWordRun(
					run,
					styleHides(properties && firstChild(properties, "pStyle")),
					styleHides,
				);
			},
			picture(node, context) {
				if (isWatermark(node)) return false;
				if (
					picture ||
					(!firstDescendant(node, "blip") &&
						!firstDescendant(node, "imagedata"))
				) {
					simplified = true;
				} else {
					picture = [node, context];
				}
				return true;
			},
		});
		let logo: Logo | undefined;
		if (picture) {
			const [shape, { paragraph, cell }] = picture;
			const imageRels = relationships(
				await zip.text(relsPath(part.target)).catch(() => null),
				folder(part.target),
			);
			const image = await pictures.read(shape, imageRels, undefined);
			if (image) {
				const container =
					firstChild(shape, "inline") ?? firstChild(shape, "anchor");
				const extent = container && firstChild(container, "extent");
				const legacy = firstDescendant(shape, "shape");
				const legacyWidth =
					legacy &&
					/(?:^|;)\s*width:\s*([\d.]+)pt/i.exec(
						attr(legacy, "style") ?? "",
					)?.[1];
				const pixels = extent
					? Number(attr(extent, "cx")) / 9525
					: (Number(legacyWidth) * 4) / 3;
				const width = Math.round(
					pixels > 0 && Number.isFinite(pixels) ? pixels : image.width,
				);
				logo = {
					src: image.src,
					width: Math.max(
						OS_LETTERHEAD_LOGO_MIN_WIDTH,
						Math.min(OS_LETTERHEAD_LOGO_MAX_WIDTH, width),
					),
					position: logoPosition(shape, first, width, paragraph, cell),
				};
			} else simplified = true;
		}
		const full = text.lines.join("\n");
		const letterhead = full
			.slice(0, OS_LETTERHEAD_MAX_CHARS)
			.toWellFormed()
			.trimEnd();
		simplified ||= text.simplified || full.length > OS_LETTERHEAD_MAX_CHARS;
		if (logo || letterhead)
			look = { ...(logo && { logo }), ...(letterhead && { letterhead }) };
		if (look || !simplified) omitted.delete(id);
	}
	// Later headers are omitted, but name their watermarks too.
	const checked = new Set<string>();
	for (const ref of [id, ...omitted]) {
		const candidate = ref ? rels.get(ref) : undefined;
		if (!candidate || checked.has(candidate.target)) continue;
		checked.add(candidate.target);
		const header =
			candidate.target === part?.target
				? root
				: await readWordPagePart(zip, candidate, "header").catch(
						() => undefined,
					);
		if (
			header &&
			["drawing", "pict"].some((tag) =>
				Array.from(descendants(header, tag)).some(isWatermark),
			)
		) {
			watermarks = true;
			break;
		}
	}
	return {
		look,
		losses: {
			headers: omitted.size,
			...(look && simplified ? { headerLayout: 1 } : {}),
			...(watermarks ? { watermarks: 1 } : {}),
		},
	};
}
