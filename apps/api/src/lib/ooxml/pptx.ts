/**
 * `.pptx` (PresentationML) written straight from a presentation output's
 * content model.
 *
 * As with the document body, the presentation body has two shapes and the
 * visual one is primary: `deck` is the 1200x675 canvas an author actually laid
 * out, and `slides` is its semantic projection. The deck is used when present,
 * so positions, sizes, colors and per-slide backgrounds survive; the outline is
 * the fallback, laid out as a title-and-bullets slide.
 */

import type { OsOutputContent } from "@tedix/api-contract/schemas/os-output-content";
import { externalWorkbookLink as externalLink } from "@tedix/api-contract/utils/workbook-links";
import { pptxChartFrame, pptxChartParts } from "./pptx-charts";
import type {
	OsPresentationCanvasSlide,
	OsPresentationElement,
	OsPresentationLayout,
	OsPresentationTheme,
	OsSlideConnectorAttachment,
} from "@tedix/api-contract/schemas/os-output-presentation";
import {
	createZip,
	relationships,
	xmlEscape,
	xmlPart,
	type ZipEntry,
} from "./zip";
import {
	parseSlideText,
	slideArrowEndpoints,
	slideBulletLine,
	slideBrandElements,
	SLIDE_TABLE_STYLE,
	slideTone,
	type PresentationAppearance,
} from "@tedix/api-contract/utils/presentation-style";
import { pptxSlideParts } from "./presentation-parts";
import {
	collectPptxImages,
	pptxPicture,
	type PptxImage,
	type PptxSvgRasterizer,
} from "./pptx-images";

type PresentationContent = Extract<OsOutputContent, { kind: "presentation" }>;

const DRAWING_NS =
	"http://schemas.openxmlformats.org/drawingml/2006/main" as const;
const PRESENTATION_NS =
	"http://schemas.openxmlformats.org/presentationml/2006/main" as const;
const REL_NS =
	"http://schemas.openxmlformats.org/officeDocument/2006/relationships" as const;

/**
 * The canvas is 1200x675 px and a widescreen slide is 12192000x6858000 EMU,
 * so one canvas pixel is exactly 10160 EMU on both axes — the deck's aspect
 * ratio is the slide's, and no letterboxing is needed.
 */
const EMU_PER_PX = 10_160;
const SLIDE_WIDTH_EMU = 12_192_000;
const SLIDE_HEIGHT_EMU = 6_858_000;

/** 1200px across 13.333in is 90px/inch, so one pixel is 0.8pt. */
function fontSize(px: number): number {
	return Math.max(100, Math.round(px * 80));
}

const DEFAULT_FONT_PX: Record<string, number> = {
	title: 44,
	subtitle: 28,
	text: 18,
	bullet: 24,
	label: 14,
	tonePill: 14,
	sectionLabel: 10,
	card: 18,
	box: 18,
	shape: 18,
};

function srgb(color: string | undefined): string | undefined {
	if (!color) return undefined;
	const match = /^#?([0-9a-f]{6})$/i.exec(color.trim());
	if (match) return match[1]!.toUpperCase();
	const short = /^#?([0-9a-f]{3})$/i.exec(color.trim());
	if (short) {
		return short[1]!
			.split("")
			.map((digit) => digit + digit)
			.join("")
			.toUpperCase();
	}
	return undefined;
}

const WEIGHT_BOLD = new Set(["semibold", "bold"]);
/**
 * DrawingML has no numeric weight axis; Office names lighter and medium faces
 * as typeface variants ("Inter Light"). Semibold and bold use the `b` flag.
 */
const WEIGHT_VARIANT: Record<string, string> = {
	light: "Light",
	medium: "Medium",
};
const TEXT_TYPES = new Set([
	"title",
	"subtitle",
	"text",
	"bullet",
	"label",
	"tonePill",
	"sectionLabel",
]);

/** First family of a CSS font stack, unquoted, for an OOXML typeface name. */
function firstFontFamily(stack: string | undefined): string | undefined {
	const family = stack
		?.split(",")[0]
		?.trim()
		.replace(/^['"]|['"]$/g, "");
	return family || undefined;
}

function runProperties(element: OsPresentationElement, hyperlink = ""): string {
	const style = element.style ?? {};
	const size = fontSize(style.fontSize ?? DEFAULT_FONT_PX[element.type] ?? 18);
	const weight = style.fontWeight ?? "normal";
	const bold = WEIGHT_BOLD.has(weight) ? ' b="1"' : "";
	// spc is in hundredths of a point; one canvas pixel is 0.8pt.
	const spacing =
		style.letterSpacing === undefined
			? ""
			: ` spc="${Math.max(-400_000, Math.min(400_000, Math.round(style.letterSpacing * 80)))}"`;
	const color = srgb(style.color);
	const fill = color
		? `<a:solidFill><a:srgbClr val="${color}"/></a:solidFill>`
		: "";
	const variant = WEIGHT_VARIANT[weight];
	const family = firstFontFamily(style.fontFamily) ?? "Arial";
	const typeface = `<a:latin typeface="${xmlEscape(
		`${family}${variant && !family.startsWith("+") ? ` ${variant}` : ""}`,
	)}"/>`;
	return `<a:rPr lang="en-US" sz="${size}"${bold}${spacing} dirty="0">${fill}${typeface}${hyperlink}</a:rPr>`;
}

type Hyperlink = (target: string | undefined) => string;

function paragraphs(
	element: OsPresentationElement,
	organization: PresentationAppearance,
	hyperlink?: Hyperlink,
): string {
	const style = element.style ?? {};
	const align =
		style.textAlign === "center"
			? ' algn="ctr"'
			: style.textAlign === "right"
				? ' algn="r"'
				: "";
	const isBullet = element.type === "bullet";
	const bulletColor = srgb(slideTone("accent", organization).color)!;
	const bullet = isBullet
		? `<a:buClr><a:srgbClr val="${bulletColor}"/></a:buClr><a:buSzPts val="480"/><a:buFont typeface="Arial"/><a:buChar char="•"/>`
		: "<a:buNone/>";
	const lines = (element.text ?? "")
		.split("\n")
		.map((line) =>
			isBullet ? slideBulletLine(line) : { level: 0, text: line },
		);
	const size =
		style.fontSize ?? (isBullet ? (element.props?.compact ? 17 : 19) : 24);
	if (element.id === "brand-slide-number") {
		const number = element.text ?? "1";
		const fieldId = `00000000-0000-4000-8000-${number.padStart(12, "0")}`;
		return `<a:p><a:pPr algn="r"/><a:fld id="{${fieldId}}" type="slidenum">${runProperties(element)}<a:t>${xmlEscape(number)}</a:t></a:fld></a:p>`;
	}
	return lines
		.filter(({ text }) => !isBullet || text)
		.map(({ level, text: line }) => {
			const runs = parseSlideText(line, element.props?.highlight)
				.map(
					(part) =>
						`<a:r>${runProperties({ ...element, style: { ...style, fontSize: size, fontWeight: part.bold ? "bold" : style.fontWeight, color: part.highlight ? slideTone("accent", organization).color : style.color } }, hyperlink?.(part.href))}<a:t${part.text.trim() !== part.text ? ' xml:space="preserve"' : ""}>${xmlEscape(part.text)}</a:t></a:r>`,
				)
				.join("");
			const indent = isBullet
				? ` marL="${(18 + level * 24) * EMU_PER_PX}" indent="${-18 * EMU_PER_PX}"${level ? ` lvl="${level}"` : ""}`
				: "";
			const lineHeight =
				style.lineHeight ??
				(isBullet
					? element.props?.compact
						? 1.45
						: 1.5
					: size >= 40
						? 1.1
						: 1.3);
			const spacing = `<a:lnSpc><a:spcPct val="${Math.round(lineHeight * 100000)}"/></a:lnSpc>${isBullet ? `<a:spcAft><a:spcPts val="${(element.props?.compact ? 8 : 10) * 80}"/></a:spcAft>` : ""}`;
			return `<a:p><a:pPr${align}${indent}>${spacing}${line.length ? bullet : "<a:buNone/>"}</a:pPr>${runs || '<a:endParaRPr lang="en-US"/>'}</a:p>`;
		})
		.join("");
}

function shapeProperties(
	element: OsPresentationElement,
	inheritPosition = false,
): string {
	const style = element.style;
	const arrow = element.type === "arrow";
	const endpoints = slideArrowEndpoints(element);
	const box = arrow
		? {
				x: Math.min(endpoints.from.x, endpoints.to.x),
				y: Math.min(endpoints.from.y, endpoints.to.y),
				width: Math.abs(endpoints.to.x - endpoints.from.x),
				height: Math.abs(endpoints.to.y - endpoints.from.y),
			}
		: element;
	const rotation = style.rotation
		? ` rot="${Math.round(style.rotation * 60_000)}"`
		: "";
	const flip = arrow
		? `${endpoints.to.x < endpoints.from.x ? ' flipH="1"' : ""}${endpoints.to.y < endpoints.from.y ? ' flipV="1"' : ""}`
		: "";
	const geometry = arrow
		? "straightConnector1"
		: element.type === "divider"
			? "line"
			: element.props?.kind === "ellipse"
				? "ellipse"
				: style.borderRadius
					? "roundRect"
					: "rect";
	const fill = presentationFill(style.background, style.opacity);
	const border = arrow
		? (element.props?.color ?? style.color ?? "#333333")
		: style.borderColor;
	const borderWidth = arrow
		? (element.props?.strokeWidth ?? style.borderWidth ?? 2)
		: (style.borderWidth ?? (border ? 1 : 0));
	const line =
		border && borderWidth > 0
			? `<a:ln w="${Math.round(borderWidth * EMU_PER_PX)}">${solidFill(border)}${element.props?.dashed || style.borderStyle === "dashed" ? '<a:prstDash val="dash"/>' : style.borderStyle === "dotted" ? '<a:prstDash val="dot"/>' : ""}${arrow && element.props?.arrowhead !== "none" ? '<a:tailEnd type="arrow" w="sm" len="sm"/>' : ""}</a:ln>`
			: "<a:ln><a:noFill/></a:ln>";
	const radius = style.borderRadius ?? 0;
	const adjust =
		geometry === "roundRect"
			? `<a:gd name="adj" fmla="val ${Math.min(50000, Math.round((radius / Math.max(1, Math.min(box.width, box.height))) * 100000))}"/>`
			: "";
	return `<p:spPr>${inheritPosition ? "" : `<a:xfrm${rotation}${flip}><a:off x="${Math.round(box.x * EMU_PER_PX)}" y="${Math.round(box.y * EMU_PER_PX)}"/><a:ext cx="${Math.max(1, Math.round(box.width * EMU_PER_PX))}" cy="${Math.max(1, Math.round(box.height * EMU_PER_PX))}"/></a:xfrm>`}<a:prstGeom prst="${geometry}"><a:avLst>${adjust}</a:avLst></a:prstGeom>${fill}${line}</p:spPr>`;
}

function solidFill(color: string | undefined, opacity = 1): string {
	const rgba = /^#([0-9a-f]{6})([0-9a-f]{2})$/i.exec(color ?? "");
	const rgb = rgba?.[1]?.toUpperCase() ?? srgb(color);
	if (!rgb) return "<a:noFill/>";
	const alpha = Math.round(
		opacity * (rgba ? parseInt(rgba[2]!, 16) / 255 : 1) * 100000,
	);
	return `<a:solidFill><a:srgbClr val="${rgb}">${alpha < 100000 ? `<a:alpha val="${alpha}"/>` : ""}</a:srgbClr></a:solidFill>`;
}

function presentationFill(color: string | undefined, opacity = 1): string {
	const gradient = /^(linear|radial)-gradient\((.*)\)$/i.exec(color ?? "");
	if (!gradient) return solidFill(color, opacity);
	const stops = Array.from(
		gradient[2]!.matchAll(/(#[0-9a-f]{6}(?:[0-9a-f]{2})?)(?:\s+([\d.]+)%)?/gi),
	);
	if (stops.length < 2) return solidFill(undefined);
	const list = stops
		.map(
			(stop, index) =>
				`<a:gs pos="${Math.round((stop[2] === undefined ? index / (stops.length - 1) : Number(stop[2]) / 100) * 100000)}">${solidFill(stop[1], opacity).replace(/<\/?a:solidFill>/g, "")}</a:gs>`,
		)
		.join("");
	const angle = Number(/^([\d.-]+)deg/.exec(gradient[2]!.trim())?.[1] ?? 180);
	return `<a:gradFill rotWithShape="1"><a:gsLst>${list}</a:gsLst>${gradient[1] === "linear" ? `<a:lin ang="${Math.round(((angle + 270) % 360) * 60000)}" scaled="1"/>` : '<a:path path="circle"><a:fillToRect l="50000" t="50000" r="50000" b="50000"/></a:path>'}</a:gradFill>`;
}

function tableXml(
	element: OsPresentationElement,
	id: number,
	rows: string[][],
): string {
	const columns = rows[0]!.length;
	const emu = (pixels: number) => Math.round(pixels * EMU_PER_PX);
	const partition = (size: number, count: number, index: number) =>
		emu((size * (index + 1)) / count) - emu((size * index) / count);
	const colXml = rows[0]!
		.map(
			(_, index) =>
				`<a:gridCol w="${partition(element.width, columns, index)}"/>`,
		)
		.join("");
	const { paddingX, paddingY, color, fontSize, borderColor, background } =
		SLIDE_TABLE_STYLE;
	const style = {
		fontSize,
		...element.style,
		color: srgb(element.style.color) ?? color,
	};
	const align =
		style.textAlign === "center"
			? ' algn="ctr"'
			: style.textAlign === "right"
				? ' algn="r"'
				: "";
	const rowXml = rows
		.map((row, index) => {
			const cells = row
				.map((cell, column) => {
					const format = element.props?.tableCellStyles?.[index]?.[column];
					const run = runProperties({
						...element,
						style: {
							...style,
							color: format?.color ?? style.color,
							fontFamily: format?.fontFamily ?? style.fontFamily,
							fontSize: format?.fontSize ?? style.fontSize,
						},
					});
					const lines = (
						[
							["L", format?.borderLeft],
							["R", format?.borderRight],
							["T", format?.borderTop],
							["B", format?.borderBottom],
						] as const
					)
						.map(
							([side, color]) =>
								`<a:ln${side} w="${EMU_PER_PX}">${solidFill(color ?? borderColor)}</a:ln${side}>`,
						)
						.join("");
					const fill = solidFill(format?.background ?? background);
					const text = cell
						.split(/\r\n?|\n/)
						.map(
							(line) =>
								`<a:p><a:pPr${align}><a:buNone/></a:pPr><a:r>${run}<a:t${line.trim() !== line ? ' xml:space="preserve"' : ""}>${xmlEscape(line)}</a:t></a:r></a:p>`,
						)
						.join("");
					return `<a:tc><a:txBody><a:bodyPr/><a:lstStyle/>${text}</a:txBody><a:tcPr marL="${emu(paddingX)}" marR="${emu(paddingX)}" marT="${emu(paddingY)}" marB="${emu(paddingY)}">${lines}${fill}</a:tcPr></a:tc>`;
				})
				.join("");
			return `<a:tr h="${partition(element.height, rows.length, index)}">${cells}</a:tr>`;
		})
		.join("");
	const rotation = element.style.rotation
		? ` rot="${Math.round(element.style.rotation * 60_000)}"`
		: "";
	return `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="${id}" name="Table ${id}"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><p:xfrm${rotation}><a:off x="${emu(element.x)}" y="${emu(element.y)}"/><a:ext cx="${emu(element.width)}" cy="${emu(element.height)}"/></p:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl><a:tblPr/><a:tblGrid>${colXml}</a:tblGrid>${rowXml}</a:tbl></a:graphicData></a:graphic></p:graphicFrame>`;
}

/** One shape, or "" for an element this exporter deliberately drops. */
function shapeXml(
	element: OsPresentationElement,
	id: number,
	organization: PresentationAppearance,
	placeholder?: { index: number; inheritPosition?: boolean },
	linkMarkup?: Hyperlink,
): string {
	if (element.type === "table") {
		const rows = element.props?.rows;
		return rows ? tableXml(element, id, rows) : "";
	}
	if (element.type === "image" || element.type === "svg") return "";
	const hyperlink = linkMarkup?.(element.link) ?? "";
	const hasText = (element.text ?? "").length > 0;
	if (!hasText && !placeholder && !hyperlink && TEXT_TYPES.has(element.type))
		return "";
	const inset = Math.round((element.style.padding ?? 0) * EMU_PER_PX);
	const anchor =
		element.style.verticalAlign === "middle"
			? ' anchor="ctr"'
			: element.style.verticalAlign === "bottom"
				? ' anchor="b"'
				: "";
	const body = hasText
		? `<p:txBody><a:bodyPr wrap="square" lIns="${inset}" tIns="${inset}" rIns="${inset}" bIns="${inset}"${anchor}>${element.props?.autoHeight ? "<a:spAutoFit/>" : "<a:normAutofit/>"}</a:bodyPr><a:lstStyle/>${paragraphs(
				element,
				organization,
				linkMarkup,
			)}</p:txBody>`
		: '<p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:endParaRPr lang="en-US"/></a:p></p:txBody>';
	return (
		`<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${xmlEscape(element.type)} ${id}">${hyperlink}</p:cNvPr>` +
		`${element.type === "shape" || placeholder ? "<p:cNvSpPr/>" : '<p:cNvSpPr txBox="1"/>'}<p:nvPr>${placeholder ? `<p:ph type="${element.type === "title" ? "title" : element.type === "subtitle" ? "subTitle" : "body"}" idx="${placeholder.index}"/>` : ""}</p:nvPr></p:nvSpPr>` +
		shapeProperties(element, placeholder?.inheritPosition) +
		body +
		"</p:sp>"
	);
}

type ShapeSites = ReturnType<typeof pptxSlideParts>["shapeSites"];

function connectorXml(
	element: OsPresentationElement,
	id: number,
	shapeSites: ShapeSites,
) {
	const connection = (
		tag: "stCxn" | "endCxn",
		attachment: OsSlideConnectorAttachment | undefined,
	) => {
		const shape = attachment && shapeSites.get(attachment.shapeId);
		if (!shape || !attachment) return "";
		// DrawingML orders the cardinal sites top, left, bottom, right.
		// The ellipse preset also has four interleaved diagonal sites.
		const side = { top: 0, left: 1, bottom: 2, right: 3 }[attachment.side];
		return `<a:${tag} id="${shape.id}" idx="${side * (shape.ellipse ? 2 : 1)}"/>`;
	};
	const links =
		connection("stCxn", element.props?.fromAttachment) +
		connection("endCxn", element.props?.toAttachment);
	return `<p:cxnSp><p:nvCxnSpPr><p:cNvPr id="${id}" name="Connector ${id}"/><p:cNvCxnSpPr>${links}</p:cNvCxnSpPr><p:nvPr/></p:nvCxnSpPr>${shapeProperties(element)}</p:cxnSp>`;
}

function slideXml(
	slide: OsPresentationCanvasSlide & { shapeSites: ShapeSites },
	organization: PresentationAppearance,
	images: Map<string, PptxImage>,
	layout: OsPresentationLayout,
	hideMaster: boolean,
	inheritBackground: boolean,
	hyperlink: Hyperlink,
): string {
	const background = inheritBackground
		? ""
		: `<p:bg><p:bgPr>${presentationFill(slide.background)}<a:effectLst/></p:bgPr></p:bg>`;
	const used = new Set<string>();
	const shapes = slide.elements
		.map((element, index) => {
			if (element.type === "arrow")
				return connectorXml(element, index + 2, slide.shapeSites);
			if (element.type === "chart" && element.props?.chart)
				return pptxChartFrame(element, index + 2, `chart${index}`, EMU_PER_PX);
			const image = images.get(element.src ?? "");
			const slot = layout.placeholders.findIndex(
				({ id, type }) =>
					id === element.placeholderId &&
					(type === element.type ||
						(type === "sectionLabel" && element.type === "text")),
			);
			const placeholder =
				slot < 0 || used.has(element.placeholderId!)
					? undefined
					: {
							index: slot + 1,
							inheritPosition:
								!element.layoutOverrides?.length &&
								!element.style.rotation &&
								(["x", "y", "width", "height"] as const).every(
									(key) => element[key] === layout.placeholders[slot]![key],
								),
						};
			if (placeholder) used.add(element.placeholderId!);
			return image
				? pptxPicture(
						element,
						index + 2,
						`image${index}`,
						image,
						hyperlink(element.link),
					)
				: shapeXml(element, index + 2, organization, placeholder, hyperlink);
		})
		.join("");
	return (
		`<p:sld xmlns:a="${DRAWING_NS}" xmlns:r="${REL_NS}" xmlns:p="${PRESENTATION_NS}"${hideMaster ? ' showMasterSp="0"' : ""}${slide.skipped ? ' show="0"' : ""}><p:cSld>` +
		background +
		'<p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>' +
		'<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>' +
		shapes +
		"</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>"
	);
}

function notesSlideXml(notes: string): string {
	const body = notes
		.split("\n")
		.map(
			(line) =>
				`<a:p><a:r><a:rPr lang="en-US" sz="1200" dirty="0"/><a:t>${xmlEscape(line)}</a:t></a:r></a:p>`,
		)
		.join("");
	return (
		`<p:notes xmlns:a="${DRAWING_NS}" xmlns:r="${REL_NS}" xmlns:p="${PRESENTATION_NS}"><p:cSld><p:spTree>` +
		'<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>' +
		'<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>' +
		'<p:sp><p:nvSpPr><p:cNvPr id="2" name="Notes Placeholder"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr>' +
		'<p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr><p:spPr/>' +
		`<p:txBody><a:bodyPr/><a:lstStyle/>${body}</p:txBody></p:sp>` +
		"</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:notes>"
	);
}

/** Lay out one outline slide when the body carries no visual deck. */
function canvasFromOutline(
	slide: PresentationContent["slides"][number],
	index: number,
): OsPresentationCanvasSlide {
	const elements: OsPresentationElement[] = [
		{
			id: `title-${index}`,
			type: "title",
			x: 72,
			y: 72,
			width: 1_056,
			height: 96,
			text: slide.title,
			style: { fontSize: 44, fontWeight: "semibold" },
		},
	];
	if (slide.bullets.length > 0) {
		elements.push({
			id: `bullet-${index}`,
			type: "bullet",
			x: 72,
			y: 200,
			width: 1_056,
			height: 380,
			text: slide.bullets.join("\n"),
			style: { fontSize: 24 },
		});
	}
	return {
		id: `slide-${index}`,
		name: slide.title.slice(0, 200) || `Slide ${index + 1}`,
		layout: slide.bullets.length > 0 ? "title-content" : "title",
		background: "#ffffff",
		elements,
		...(slide.notes ? { notes: slide.notes } : {}),
		...(slide.skipped ? { skipped: true } : {}),
	};
}

function themeXml(theme: OsPresentationTheme | undefined): string {
	const heading = firstFontFamily(theme?.headingFont) ?? "Calibri Light";
	const body = firstFontFamily(theme?.bodyFont) ?? "Calibri";
	return (
		`<a:theme xmlns:a="${DRAWING_NS}" name="Tedix"><a:themeElements>` +
		`<a:clrScheme name="Tedix"><a:dk1><a:srgbClr val="${srgb(theme?.foreground) ?? "000000"}"/></a:dk1>` +
		`<a:lt1><a:srgbClr val="${srgb(theme?.background) ?? "FFFFFF"}"/></a:lt1>` +
		'<a:dk2><a:srgbClr val="1F2933"/></a:dk2><a:lt2><a:srgbClr val="F5F7FA"/></a:lt2>' +
		`<a:accent1><a:srgbClr val="${srgb(theme?.accent) ?? "2F6FED"}"/></a:accent1><a:accent2><a:srgbClr val="7A5AF8"/></a:accent2>` +
		'<a:accent3><a:srgbClr val="16A394"/></a:accent3><a:accent4><a:srgbClr val="F79009"/></a:accent4>' +
		'<a:accent5><a:srgbClr val="D92D20"/></a:accent5><a:accent6><a:srgbClr val="475467"/></a:accent6>' +
		'<a:hlink><a:srgbClr val="2F6FED"/></a:hlink><a:folHlink><a:srgbClr val="7A5AF8"/></a:folHlink></a:clrScheme>' +
		`<a:fontScheme name="Tedix"><a:majorFont><a:latin typeface="${xmlEscape(heading)}"/><a:ea typeface=""/><a:cs typeface=""/></a:majorFont>` +
		`<a:minorFont><a:latin typeface="${xmlEscape(body)}"/><a:ea typeface=""/><a:cs typeface=""/></a:minorFont></a:fontScheme>` +
		'<a:fmtScheme name="Tedix">' +
		'<a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill>' +
		'<a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst>' +
		'<a:lnStyleLst><a:ln w="6350"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln>' +
		'<a:ln w="12700"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln>' +
		'<a:ln w="19050"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst>' +
		"<a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle>" +
		"<a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>" +
		'<a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill>' +
		'<a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst>' +
		"</a:fmtScheme></a:themeElements></a:theme>"
	);
}

const EMPTY_SP_TREE =
	'<p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>' +
	'<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr></p:spTree>';

const CLR_MAP =
	'<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>';

function slideMasterXml(layoutCount: number, shapes: string) {
	return (
		`<p:sldMaster xmlns:a="${DRAWING_NS}" xmlns:r="${REL_NS}" xmlns:p="${PRESENTATION_NS}">` +
		`<p:cSld><p:bg><p:bgPr><a:solidFill><a:schemeClr val="bg1"/></a:solidFill><a:effectLst/></p:bgPr></p:bg>${EMPTY_SP_TREE.replace("</p:spTree>", () => `${shapes}</p:spTree>`)}</p:cSld>` +
		CLR_MAP +
		`<p:sldLayoutIdLst>${Array.from({ length: layoutCount }, (_, index) => `<p:sldLayoutId id="${2147483649 + index}" r:id="layout${index + 1}"/>`).join("")}</p:sldLayoutIdLst>` +
		"</p:sldMaster>"
	);
}

function slideLayoutXml(
	layout: OsPresentationLayout,
	organization: PresentationAppearance,
) {
	const shapes = layout.placeholders
		.map((element, index) =>
			shapeXml({ ...element, text: undefined }, index + 2, organization, {
				index: index + 1,
			}),
		)
		.join("");
	return (
		`<p:sldLayout xmlns:a="${DRAWING_NS}" xmlns:r="${REL_NS}" xmlns:p="${PRESENTATION_NS}" type="${shapes ? "cust" : "blank"}" preserve="1">` +
		`<p:cSld name="${xmlEscape(layout.name)}">${EMPTY_SP_TREE.replace("</p:spTree>", () => `${shapes}</p:spTree>`)}</p:cSld>` +
		"<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>"
	);
}

const NOTES_MASTER_XML =
	`<p:notesMaster xmlns:a="${DRAWING_NS}" xmlns:r="${REL_NS}" xmlns:p="${PRESENTATION_NS}">` +
	`<p:cSld>${EMPTY_SP_TREE}</p:cSld>` +
	CLR_MAP +
	"</p:notesMaster>";

/** Build the `.pptx` bytes for a presentation output's current revision. */
export async function buildPptx(
	content: PresentationContent,
	organization: PresentationAppearance = {},
	rasterizeSvg?: PptxSvgRasterizer,
): Promise<Uint8Array> {
	const theme = content.deck?.theme;
	organization = { ...organization, slideColors: theme };
	const logo = content.deck?.logo;
	const layouts = [
		{ id: "", name: "Blank", placeholders: [] },
		...(content.deck?.layouts ?? []),
	];
	const hideMaster = (index: number) =>
		index === 0 && !!logo && !logo.showOnCover;
	const canvasSlides: OsPresentationCanvasSlide[] =
		content.deck && content.deck.slides.length > 0
			? content.deck.slides
			: content.slides.map(canvasFromOutline);
	// An empty deck still has to be a readable file, not a zero-slide package
	// PowerPoint refuses to open.
	const slides = (
		canvasSlides.length > 0
			? canvasSlides
			: [canvasFromOutline({ title: "Untitled", bullets: [] }, 0)]
	).map((slide, index) => {
		const parts = pptxSlideParts(slide, organization, theme);
		const chrome = slideBrandElements(theme, index).filter(
			(element) => element.id === "brand-slide-number" || hideMaster(index),
		);
		return { ...slide, ...parts, elements: [...parts.elements, ...chrome] };
	});
	const logoCanvas = {
		...slides[0]!,
		backgroundImage: undefined,
		dotGridOpacity: undefined,
		insetSurface: undefined,
		elements: [],
	};
	const masterLogo = pptxSlideParts(logoCanvas, organization, theme, logo)
		.elements[0];
	const images = await collectPptxImages(
		masterLogo
			? [...slides, { ...logoCanvas, elements: [masterLogo] }]
			: slides,
		rasterizeSvg,
	);
	const masterImage = masterLogo && images.get(masterLogo.src!);
	const masterBrand = [
		...slideBrandElements(theme).map((element) =>
			shapeXml(element, 2, organization),
		),
		masterImage ? pptxPicture(masterLogo!, 3, "brandLogo", masterImage) : "",
	].join("");
	const themeContent = themeXml(theme);
	const parts: ZipEntry[] = [
		...Array.from(images.values()).flatMap((image) => [
			{ name: `ppt/media/${image.name}`, data: image.data },
			...(image.svg
				? [
						{
							name: `ppt/media/${image.name.replace(/\.png$/, ".svg")}`,
							data: image.svg,
						},
					]
				: []),
		]),
		xmlPart(
			"_rels/.rels",
			relationships([
				{
					id: "rId1",
					type: `${REL_NS}/officeDocument`,
					target: "ppt/presentation.xml",
				},
			]),
		),
		// PowerPoint repairs decks when slide and notes masters share a theme part.
		xmlPart("ppt/theme/theme1.xml", themeContent),
		xmlPart("ppt/theme/theme2.xml", themeContent),
		xmlPart(
			"ppt/slideMasters/slideMaster1.xml",
			slideMasterXml(layouts.length, masterBrand),
		),
		xmlPart(
			"ppt/slideMasters/_rels/slideMaster1.xml.rels",
			relationships([
				...layouts.map((_, index) => ({
					id: `layout${index + 1}`,
					type: `${REL_NS}/slideLayout`,
					target: `../slideLayouts/slideLayout${index + 1}.xml`,
				})),
				{ id: "theme", type: `${REL_NS}/theme`, target: "../theme/theme1.xml" },
				...(masterImage
					? [
							{
								id: "brandLogo",
								type: `${REL_NS}/image`,
								target: `../media/${masterImage.name}`,
							},
						]
					: []),
				...(masterImage?.svg
					? [
							{
								id: "brandLogoSvg",
								type: `${REL_NS}/image`,
								target: `../media/${masterImage.name.replace(/\.png$/, ".svg")}`,
							},
						]
					: []),
			]),
		),
		...layouts.flatMap((layout, index) => [
			xmlPart(
				`ppt/slideLayouts/slideLayout${index + 1}.xml`,
				slideLayoutXml(layout, organization),
			),
			xmlPart(
				`ppt/slideLayouts/_rels/slideLayout${index + 1}.xml.rels`,
				relationships([
					{
						id: "rId1",
						type: `${REL_NS}/slideMaster`,
						target: "../slideMasters/slideMaster1.xml",
					},
				]),
			),
		]),
		xmlPart("ppt/notesMasters/notesMaster1.xml", NOTES_MASTER_XML),
		xmlPart(
			"ppt/notesMasters/_rels/notesMaster1.xml.rels",
			relationships([
				{ id: "rId1", type: `${REL_NS}/theme`, target: "../theme/theme2.xml" },
			]),
		),
	];

	const notesOverrides: string[] = [];
	const chartOverrides: string[] = [];
	for (const [index, slide] of slides.entries()) {
		const number = index + 1;
		const layoutIndex = Math.max(
			0,
			layouts.findIndex(({ id }) => id === (slide.layoutId ?? slide.layout)),
		);
		const slideRels: Parameters<typeof relationships>[0] = [
			{
				id: "rId1",
				type: `${REL_NS}/slideLayout`,
				target: `../slideLayouts/slideLayout${layoutIndex + 1}.xml`,
			},
		];
		const hyperlinks = new Map<string, string>();
		const hyperlink: Hyperlink = (target) => {
			const link = externalLink(target);
			if (!link) return "";
			let id = hyperlinks.get(link);
			if (!id) {
				id = `link${hyperlinks.size}`;
				hyperlinks.set(link, id);
				slideRels.push({
					id,
					type: `${REL_NS}/hyperlink`,
					target: link,
					mode: "External",
				});
			}
			return `<a:hlinkClick r:id="${id}"/>`;
		};
		for (const [elementIndex, element] of slide.elements.entries()) {
			if (element.type === "chart" && element.props?.chart) {
				const name = `chart${number}-${elementIndex}`;
				slideRels.push({
					id: `chart${elementIndex}`,
					type: `${REL_NS}/chart`,
					target: `../charts/${name}.xml`,
				});
				parts.push(...(await pptxChartParts(element.props.chart, name)));
				chartOverrides.push(
					`<Override PartName="/ppt/charts/${name}.xml" ContentType="application/vnd.openxmlformats-officedocument.drawingml.chart+xml"/>`,
				);
				continue;
			}
			const image = images.get(element.src ?? "");
			if (image)
				slideRels.push({
					id: `image${elementIndex}`,
					type: `${REL_NS}/image`,
					target: `../media/${image.name}`,
				});
			if (image?.svg)
				slideRels.push({
					id: `image${elementIndex}Svg`,
					type: `${REL_NS}/image`,
					target: `../media/${image.name.replace(/\.png$/, ".svg")}`,
				});
		}
		parts.push(
			xmlPart(
				`ppt/slides/slide${number}.xml`,
				slideXml(
					slide,
					organization,
					images,
					layouts[layoutIndex]!,
					hideMaster(index),
					!!theme?.background &&
						!slide.backgroundOverride &&
						slide.background === theme.background,
					hyperlink,
				),
			),
		);

		if (slide.notes) {
			slideRels.push({
				id: "rId2",
				type: `${REL_NS}/notesSlide`,
				target: `../notesSlides/notesSlide${number}.xml`,
			});
			parts.push(
				xmlPart(
					`ppt/notesSlides/notesSlide${number}.xml`,
					notesSlideXml(slide.notes),
				),
				xmlPart(
					`ppt/notesSlides/_rels/notesSlide${number}.xml.rels`,
					relationships([
						{
							id: "rId1",
							type: `${REL_NS}/notesMaster`,
							target: "../notesMasters/notesMaster1.xml",
						},
						{
							id: "rId2",
							type: `${REL_NS}/slide`,
							target: `../slides/slide${number}.xml`,
						},
					]),
				),
			);
			notesOverrides.push(
				`<Override PartName="/ppt/notesSlides/notesSlide${number}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.notesSlide+xml"/>`,
			);
		}
		parts.push(
			xmlPart(
				`ppt/slides/_rels/slide${number}.xml.rels`,
				relationships(slideRels),
			),
		);
	}

	// rId1 is the master, then one per slide, then the notes master and theme.
	const notesMasterRelId = `rId${slides.length + 2}`;
	const presentationRels = relationships([
		{
			id: "rId1",
			type: `${REL_NS}/slideMaster`,
			target: "slideMasters/slideMaster1.xml",
		},
		...slides.map((_slide, index) => ({
			id: `rId${index + 2}`,
			type: `${REL_NS}/slide`,
			target: `slides/slide${index + 1}.xml`,
		})),
		{
			id: notesMasterRelId,
			type: `${REL_NS}/notesMaster`,
			target: "notesMasters/notesMaster1.xml",
		},
		{
			id: `rId${slides.length + 3}`,
			type: `${REL_NS}/theme`,
			target: "theme/theme1.xml",
		},
	]);

	const presentation =
		`<p:presentation xmlns:a="${DRAWING_NS}" xmlns:r="${REL_NS}" xmlns:p="${PRESENTATION_NS}" saveSubsetFonts="1">` +
		'<p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>' +
		`<p:notesMasterIdLst><p:notesMasterId r:id="${notesMasterRelId}"/></p:notesMasterIdLst>` +
		`<p:sldIdLst>${slides
			.map(
				(_slide, index) =>
					`<p:sldId id="${256 + index}" r:id="rId${index + 2}"/>`,
			)
			.join("")}</p:sldIdLst>` +
		`<p:sldSz cx="${SLIDE_WIDTH_EMU}" cy="${SLIDE_HEIGHT_EMU}"/>` +
		'<p:notesSz cx="6858000" cy="9144000"/>' +
		"</p:presentation>";

	parts.push(
		xmlPart("ppt/presentation.xml", presentation),
		xmlPart("ppt/_rels/presentation.xml.rels", presentationRels),
	);

	const contentTypes =
		'<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
		'<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
		'<Default Extension="xml" ContentType="application/xml"/><Default Extension="txt" ContentType="text/plain"/>' +
		(chartOverrides.length
			? '<Default Extension="xlsx" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"/>'
			: "") +
		["png", "jpeg", "gif", "webp", "svg"]
			.map(
				(extension) =>
					`<Default Extension="${extension}" ContentType="image/${extension === "svg" ? "svg+xml" : extension}"/>`,
			)
			.join("") +
		'<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>' +
		'<Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>' +
		layouts
			.map(
				(_, index) =>
					`<Override PartName="/ppt/slideLayouts/slideLayout${index + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>`,
			)
			.join("") +
		'<Override PartName="/ppt/notesMasters/notesMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.notesMaster+xml"/>' +
		'<Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>' +
		'<Override PartName="/ppt/theme/theme2.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>' +
		slides
			.map(
				(_slide, index) =>
					`<Override PartName="/ppt/slides/slide${index + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`,
			)
			.join("") +
		notesOverrides.join("") +
		chartOverrides.join("") +
		"</Types>";

	if (
		slides.some((slide) =>
			slide.elements.some(
				(element) => element.type === "svg" && !images.has(element.src ?? ""),
			),
		)
	)
		parts.push({
			name: "export-notes.txt",
			data: new TextEncoder().encode(
				"SVG elements were omitted from this PPTX export. Use PNG or JPEG images, or export PDF/PNG to preserve SVG artwork.",
			),
		});
	return createZip([xmlPart("[Content_Types].xml", contentTypes), ...parts]);
}
