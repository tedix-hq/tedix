import type {
	OsPresentationCanvasSlide,
	OsPresentationDeck,
	OsPresentationElement,
	OsPresentationLogo,
	OsPresentationTheme,
	OsSlideConnectorAttachment,
} from "@tedix/api-contract/schemas/os-output-presentation";
import {
	DEFAULT_ORGANIZATION_OS_THEME,
	type OrganizationOsTheme,
} from "../schemas/os-theme";
import { escapeHtml } from "./escape-html";
import { fontFallback } from "./os-document-look";
import {
	OS_SLIDE_MAX_X,
	OS_SLIDE_MAX_Y,
	OS_SLIDE_MIN_X,
	OS_SLIDE_MIN_Y,
} from "./os-output-limits";
import { slideChartMarkup } from "./os-workbook-charts";
import { slideTextLinks } from "./presentation-links";

export interface PresentationAppearance {
	name?: string;
	logoUrl?: string | null;
	appearance?: OrganizationOsTheme | null;
	slideColors?: Pick<OsPresentationTheme, "foreground" | "accent">;
}

export function slideTone(
	tone: NonNullable<OsPresentationElement["props"]>["tone"] = "neutral",
	organization: PresentationAppearance = {},
) {
	const theme = organization.appearance ?? DEFAULT_ORGANIZATION_OS_THEME;
	const color =
		(tone === "neutral"
			? organization.slideColors?.foreground
			: tone === "accent"
				? organization.slideColors?.accent
				: undefined) ??
		theme.slideTones?.[tone] ??
		{
			neutral: theme.light.foreground,
			accent: theme.light.accent,
			success: "#15803d",
			warning: "#a16207",
			danger: "#b91c1c",
			info: "#0369a1",
		}[tone];
	return { color, fill: `${color}14`, border: `${color}40` };
}

export function slideArrowEndpoints(element: OsPresentationElement) {
	return {
		from: element.props?.from ?? {
			x: element.x + 2,
			y: element.y + element.height / 2,
		},
		to: element.props?.to ?? {
			x: element.x + element.width - 2,
			y: element.y + element.height / 2,
		},
	};
}

export const SLIDE_CONNECTOR_SIDES = [
	"top",
	"right",
	"bottom",
	"left",
] as const;

export function isSlideConnectorShape(element: OsPresentationElement) {
	return (
		element.type === "shape" ||
		element.type === "box" ||
		element.type === "card"
	);
}

export function slideShapeCenter(shape: OsPresentationElement) {
	return { x: shape.x + shape.width / 2, y: shape.y + shape.height / 2 };
}

/** Rotate about the same center as the CSS and PowerPoint shape. */
export function slideShapePoint(
	shape: OsPresentationElement,
	point: { x: number; y: number },
	inverse = false,
) {
	const angle =
		((shape.style.rotation ?? 0) * Math.PI * (inverse ? -1 : 1)) / 180;
	const center = slideShapeCenter(shape);
	const dx = point.x - center.x;
	const dy = point.y - center.y;
	return {
		x: center.x + dx * Math.cos(angle) - dy * Math.sin(angle),
		y: center.y + dx * Math.sin(angle) + dy * Math.cos(angle),
	};
}

export function slideConnectorSite(
	shape: OsPresentationElement,
	side: OsSlideConnectorAttachment["side"],
) {
	const { x, y } = slideShapeCenter(shape);
	const point = {
		top: { x, y: shape.y },
		right: { x: shape.x + shape.width, y },
		bottom: { x, y: shape.y + shape.height },
		left: { x: shape.x, y },
	}[side];
	return slideShapePoint(shape, point);
}

/** Attachments refer only to shapes on the same slide. Keep free coordinates as a fallback. */
export function slideConnectorElements(
	elements: readonly OsPresentationElement[],
) {
	if (
		!elements.some(
			(element) =>
				element.type === "arrow" &&
				(element.props?.fromAttachment || element.props?.toAttachment),
		)
	)
		return elements;
	const shapes = new Map(
		elements.filter(isSlideConnectorShape).map((shape) => [shape.id, shape]),
	);
	return elements.map((element) => {
		if (element.type !== "arrow") return element;
		const { fromAttachment, toAttachment } = element.props ?? {};
		const resolve = (attachment: OsSlideConnectorAttachment | undefined) => {
			const shape = attachment && shapes.get(attachment.shapeId);
			return shape && slideConnectorSite(shape, attachment.side);
		};
		const from = resolve(fromAttachment);
		const to = resolve(toAttachment);
		if (!from && !to) return element;
		return {
			...element,
			// Attached endpoints are already in slide coordinates.
			style: element.style.rotation
				? { ...element.style, rotation: undefined }
				: element.style,
			props: {
				...element.props,
				...slideArrowEndpoints(element),
				...(from && { from }),
				...(to && { to }),
			},
		};
	});
}

export function slideElementBox(element: OsPresentationElement) {
	if (element.type !== "arrow" || (!element.props?.from && !element.props?.to))
		return element;
	const { from, to } = slideArrowEndpoints(element);
	const x = Math.max(OS_SLIDE_MIN_X, Math.min(from.x, to.x) - 16);
	const y = Math.max(OS_SLIDE_MIN_Y, Math.min(from.y, to.y) - 28);
	return {
		...element,
		x,
		y,
		width: Math.max(32, Math.max(from.x, to.x) - x + 16),
		height: Math.max(56, Math.max(from.y, to.y) - y + 28),
	};
}

export function presentationCanvasLength(value: number): string {
	return `calc(${value} * 100cqw / 1200)`;
}

/**
 * The font stack an element renders with: its own override first, then the
 * deck theme — `headingFont` for title and subtitle elements, `bodyFont` for
 * every other text-bearing element.
 */
export function slideThemeFontFamily(
	element: Pick<OsPresentationElement, "type" | "style">,
	theme: OsPresentationTheme | undefined,
): string | undefined {
	return (
		element.style?.fontFamily ??
		(element.type === "title" || element.type === "subtitle"
			? theme?.headingFont
			: theme?.bodyFont)
	);
}

export const SLIDE_TABLE_STYLE = {
	fontSize: 16,
	color: "#171717",
	background: "#ffffff",
	borderColor: "#a3a3a3",
	paddingX: 6,
	paddingY: 3,
};

/** Shared by slide editors, viewers and fixed-size PDF/PNG exports. */
export function slideElementStyle(
	element: OsPresentationElement,
	sizing: "canvas" | "pixels" = "canvas",
	organization: PresentationAppearance = {},
	theme?: OsPresentationTheme,
) {
	const { style } = element;
	const font = slideThemeFontFamily(element, theme) || "Arial";
	const fallback = fontFallback(font);
	const box = slideElementBox(element);
	const shape = element.type === "shape";
	const verticalAlign = style.verticalAlign ?? (shape ? "middle" : undefined);
	const container = element.type === "card" || element.type === "box";
	const pill =
		element.type === "tonePill" ||
		(element.type === "label" && element.props?.tone !== undefined);
	// A section label is the small uppercase heading above a slide's title.
	const section = element.type === "sectionLabel";
	const tone = slideTone(
		element.props?.tone ?? (section ? "accent" : undefined),
		organization,
	);
	const table = element.type === "table";
	const fontSize =
		style.fontSize ?? (table ? SLIDE_TABLE_STYLE.fontSize : section ? 10 : 24);
	const length =
		sizing === "pixels"
			? (value: number) => `${value}px`
			: presentationCanvasLength;
	return {
		left: sizing === "pixels" ? length(box.x) : `${(box.x / 1200) * 100}%`,
		top: sizing === "pixels" ? length(box.y) : `${(box.y / 675) * 100}%`,
		width:
			sizing === "pixels" ? length(box.width) : `${(box.width / 1200) * 100}%`,
		// Text with auto height takes the height its content needs.
		height: element.props?.autoHeight
			? "auto"
			: sizing === "pixels"
				? length(box.height)
				: `${(box.height / 675) * 100}%`,
		fontFamily: fallback ? `${font}, ${fallback}` : font,
		fontSize: length(fontSize),
		lineHeight: style.lineHeight ?? (fontSize >= 40 ? 1.1 : 1.3),
		fontWeight:
			style.fontWeight === "semibold"
				? 600
				: style.fontWeight === "medium"
					? 500
					: style.fontWeight === "light"
						? 300
						: (style.fontWeight ?? (section || pill ? 600 : "normal")),
		letterSpacing:
			style.letterSpacing === undefined
				? section
					? length(1)
					: "normal"
				: length(style.letterSpacing),
		textTransform: section ? ("uppercase" as const) : undefined,
		display: verticalAlign ? "flex" : undefined,
		flexDirection: verticalAlign ? ("column" as const) : undefined,
		justifyContent:
			verticalAlign === "middle"
				? "center"
				: verticalAlign === "bottom"
					? "flex-end"
					: verticalAlign
						? "flex-start"
						: undefined,
		color:
			style.color ??
			(table
				? SLIDE_TABLE_STYLE.color
				: pill || section
					? tone.color
					: organization.slideColors?.foreground),
		background: style.background ?? (container || pill ? tone.fill : undefined),
		borderColor: style.borderColor ?? (container ? tone.border : undefined),
		borderStyle:
			style.borderWidth || container
				? element.props?.dashed
					? "dashed"
					: (style.borderStyle ?? "solid")
				: undefined,
		borderWidth:
			style.borderWidth !== undefined || container
				? length(style.borderWidth ?? 1)
				: undefined,
		borderRadius:
			element.type === "shape" && element.props?.kind === "ellipse"
				? "50%"
				: length(
						element.props?.radius ??
							style.borderRadius ??
							(pill ? 600 : container ? 2 : 0),
					),
		textAlign: style.textAlign ?? (shape ? "center" : undefined),
		opacity: style.opacity,
		boxShadow:
			element.type === "card" && element.props?.topStripe
				? `inset 0 ${length(4)} 0 ${tone.color}`
				: undefined,
		transform: style.rotation ? `rotate(${style.rotation}deg)` : undefined,
		padding:
			style.padding !== undefined
				? length(style.padding)
				: container
					? length(element.type === "card" ? 20 : 14)
					: pill
						? `${length(5)} ${length(12)}`
						: 0,
		boxSizing: "border-box" as const,
	};
}

export function parseSlideText(
	text: string,
	highlight: string[] = [],
): { text: string; bold: boolean; href?: string; highlight?: boolean }[] {
	const links = [...slideTextLinks(text)];
	// Link destinations and labels have their own delimiters. Hide them while
	// finding bold spans around the links, keeping the original offsets.
	let masked = "";
	let offset = 0;
	for (const { index, source } of links) {
		masked += text.slice(offset, index) + " ".repeat(source.length);
		offset = index + source.length;
	}
	masked += text.slice(offset);

	const parts: { text: string; bold: boolean; href?: string }[] = [];
	const append = (value: string, bold: boolean, href?: string) => {
		if (value) parts.push({ text: value, bold, ...(href ? { href } : {}) });
	};
	let linkIndex = 0;
	const appendRange = (start: number, end: number, bold: boolean) => {
		while (linkIndex < links.length && links[linkIndex]!.index < end) {
			const { index, source, label, href } = links[linkIndex++]!;
			append(text.slice(start, index), bold);
			if (!href) append(source, bold);
			else
				for (const part of label.split(/(\*\*[^*]+\*\*)/g)) {
					const strong = /^\*\*[^*]+\*\*$/.test(part);
					append(strong ? part.slice(2, -2) : part, bold || strong, href);
				}
			start = index + source.length;
		}
		append(text.slice(start, end), bold);
	};
	offset = 0;
	for (const match of masked.matchAll(/\*\*[^*]+\*\*/g)) {
		appendRange(offset, match.index, false);
		offset = match.index + match[0].length;
		appendRange(match.index + 2, offset - 2, true);
	}
	appendRange(offset, text.length, false);
	const words = highlight.filter(Boolean).sort((a, b) => b.length - a.length);
	if (!words.length) return parts;
	const expression = new RegExp(
		`(${words.map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`,
		"g",
	);
	return parts.flatMap((part) =>
		part.text
			.split(expression)
			.filter(Boolean)
			.map((text) => ({
				...part,
				text,
				...(words.includes(text) ? { highlight: true } : {}),
			})),
	);
}

/** Arrow geometry in the element's own canvas units; rotation belongs to its box. */
export function slideArrowPath(element: OsPresentationElement): string {
	if (element.props?.from || element.props?.to) {
		const box = slideElementBox(element);
		const { from, to } = slideArrowEndpoints(element);
		const angle = Math.atan2(to.y - from.y, to.x - from.x);
		const head = Math.min(12, Math.hypot(to.x - from.x, to.y - from.y) / 3);
		const x = to.x - box.x,
			y = to.y - box.y;
		if (element.props.arrowhead === "none")
			return `M ${from.x - box.x} ${from.y - box.y} L ${x} ${y}`;
		return `M ${from.x - box.x} ${from.y - box.y} L ${x} ${y} M ${x - head * Math.cos(angle - Math.PI / 6)} ${y - head * Math.sin(angle - Math.PI / 6)} L ${x} ${y} L ${x - head * Math.cos(angle + Math.PI / 6)} ${y - head * Math.sin(angle + Math.PI / 6)}`;
	}
	const { width, height } = element;
	const inset = 2;
	const middle = height / 2;
	const head = Math.min(height / 2 - inset, width / 4);
	const tip = width - inset;
	if (element.props?.arrowhead === "none")
		return `M ${inset} ${middle} H ${tip}`;
	return `M ${inset} ${middle} H ${tip} M ${tip - head} ${middle - head} L ${tip} ${middle} L ${tip - head} ${middle + head}`;
}

export const escapeSlideHtml = escapeHtml;

/** Reject declaration injection and CSS network loads before serializing HTML. */
export function slideCss(
	style: Record<string, string | number | undefined>,
): string {
	return Object.entries(style)
		.flatMap(([key, value]) => {
			if (value === undefined) return [];
			const text = String(value);
			if (
				!/^[a-zA-Z0-9 #.,%()'"*+\-/]*$/.test(text) ||
				Array.from(text.matchAll(/([a-z-]+)\s*\(/gi)).some(
					(match) =>
						!/^(?:(?:repeating-)?(?:linear|radial|conic)-gradient|rgba?|hsla?|oklch|oklab|lab|lch|color|color-mix|calc|rotate)$/i.test(
							match[1]!,
						),
				)
			)
				return [];
			return [
				`${key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}:${escapeSlideHtml(text)}`,
			];
		})
		.join(";");
}

export function slideImageSource(
	source: string | null | undefined,
): string | undefined {
	return source &&
		/^(https:\/\/|data:image\/(?:png|jpeg|gif|webp|svg\+xml);)/i.test(source)
		? source
		: undefined;
}

/** The element's `object-position` value, or undefined when the image is centered. */
export function slideFocalPosition(
	element: OsPresentationElement,
): string | undefined {
	const focal = element.props?.focalPoint;
	if (!focal) return undefined;
	const percent = (value: number) =>
		String(Math.round(Math.max(0, Math.min(1, value)) * 10000) / 100);
	return `${percent(focal.x)}% ${percent(focal.y)}%`;
}

export function slideTextMarkup(
	text: string,
	element: OsPresentationElement,
	organization: PresentationAppearance = {},
	links = false,
): string {
	const accent = slideTone("accent", organization).color;
	return parseSlideText(text, element.props?.highlight)
		.map((part) => {
			let body = escapeSlideHtml(part.text);
			if (part.bold) body = `<strong style="font-weight:700">${body}</strong>`;
			if (part.highlight)
				body = `<span style="${slideCss({ color: accent })}">${body}</span>`;
			if (part.href) {
				const style =
					'style="color:inherit;text-decoration:underline;position:relative"';
				body = links
					? `<a href="${escapeSlideHtml(part.href)}" target="_blank" rel="noopener noreferrer" ${style}>${body}</a>`
					: `<span style="text-decoration:underline">${body}</span>`;
			}
			return body;
		})
		.join("");
}

/** Leading tabs are list levels; spaces and empty lines keep their old meaning. */
export function slideBulletLine(line: string) {
	return {
		level: Math.min(8, line.match(/^\t*/)?.[0].length ?? 0),
		text: line.trim(),
	};
}

/** Escaped content markup is shared verbatim by OS and PDF/PNG exports. */
export function slideElementMarkup(
	element: OsPresentationElement,
	sizing: "canvas" | "pixels" = "canvas",
	organization: PresentationAppearance = {},
	links = false,
): string {
	const length =
		sizing === "pixels"
			? (value: number) => `${value}px`
			: presentationCanvasLength;
	const props = element.props;
	const text = (value: string) =>
		slideTextMarkup(value, element, organization, links);
	if (element.type === "chart" && props?.chart)
		return slideChartMarkup(props.chart);
	if (element.type === "table" && props?.rows) {
		const rows = props.rows;
		const { borderColor, background, paddingX, paddingY } = SLIDE_TABLE_STYLE;
		const cellCss = `box-sizing:border-box;min-width:0;overflow:hidden;border-right:1px solid ${borderColor};border-bottom:1px solid ${borderColor};padding:${length(paddingY)} ${length(paddingX)};white-space:pre-wrap;overflow-wrap:anywhere`;
		const rowCss = `display:grid;min-height:0;grid-template-columns:repeat(${rows[0]!.length},minmax(0,1fr))`;
		const markup = rows
			.map((row, rowIndex) => {
				const cells = row
					.map((cell, columnIndex) => {
						const style = props.tableCellStyles?.[rowIndex]?.[columnIndex];
						const format = style
							? slideCss({
									color: style.color,
									background: style.background,
									fontFamily: style.fontFamily,
									fontSize:
										style.fontSize === undefined
											? undefined
											: length(style.fontSize),
									borderTop: style.borderTop && `1px solid ${style.borderTop}`,
									borderRight:
										style.borderRight && `1px solid ${style.borderRight}`,
									borderBottom:
										style.borderBottom && `1px solid ${style.borderBottom}`,
									borderLeft:
										style.borderLeft && `1px solid ${style.borderLeft}`,
								})
							: "";
						return `<div role="cell" data-table-cell="${rowIndex},${columnIndex}" style="${cellCss};${escapeSlideHtml(format)}">${escapeSlideHtml(cell)}</div>`;
					})
					.join("");
				return `<div role="row" style="${rowCss}">${cells}</div>`;
			})
			.join("");
		return `<div role="table" style="box-sizing:border-box;width:100%;height:100%;display:grid;grid-template-rows:repeat(${rows.length},minmax(0,1fr));background:${background};border-top:1px solid ${borderColor};border-left:1px solid ${borderColor}">${markup}</div>`;
	}
	const focal = slideFocalPosition(element);
	const image = (source: string, alt: string) => {
		const zoom = props?.cropZoom;
		const fit = zoom || element.style.fit === "cover" ? "cover" : "contain";
		const transform = zoom
			? `;transform:scale(${Number(zoom)});transform-origin:${focal ?? "50% 50%"}`
			: "";
		const markup = `<img src="${escapeSlideHtml(source)}" alt="${escapeSlideHtml(alt)}" draggable="false" class="h-full w-full object-${fit}" style="width:100%;height:100%;object-fit:${fit}${focal ? `;object-position:${escapeSlideHtml(focal)}` : ""}${transform}">`;
		return zoom
			? `<div data-picture-crop style="width:100%;height:100%;overflow:hidden;border-radius:inherit">${markup}</div>`
			: markup;
	};
	if (element.type === "logo") {
		const source = slideImageSource(element.src ?? organization.logoUrl);
		return source
			? image(source, organization.name ?? "Organization logo")
			: text(organization.name ?? "");
	}
	if (element.type === "image" || element.type === "svg") {
		const source = slideImageSource(element.src);
		return source ? image(source, element.text ?? "Slide visual") : "";
	}
	if (element.type === "divider") return "";
	if (element.type === "shape")
		return element.text
			? `<div style="white-space:pre-wrap;overflow-wrap:anywhere">${text(element.text)}</div>`
			: "";
	if (element.type === "arrow") {
		const box = slideElementBox(element);
		const color =
			props?.color ??
			element.style.color ??
			slideTone("neutral", organization).color;
		const endpoints = slideArrowEndpoints(element);
		const label = props?.label ?? "";
		return `<svg width="100%" height="100%" viewBox="0 0 ${escapeSlideHtml(String(box.width))} ${escapeSlideHtml(String(box.height))}" style="pointer-events:none;overflow:visible"><path d="${escapeSlideHtml(slideArrowPath(element))}" fill="none" stroke="${escapeSlideHtml(color)}" stroke-width="${escapeSlideHtml(String(props?.strokeWidth ?? element.style.borderWidth ?? 2))}"${props?.dashed ? ' stroke-dasharray="6 6"' : ""}/>${label ? `<text x="${escapeSlideHtml(String((endpoints.from.x + endpoints.to.x) / 2 - box.x))}" y="${escapeSlideHtml(String((endpoints.from.y + endpoints.to.y) / 2 - box.y - 8))}" text-anchor="middle" fill="${escapeSlideHtml(color)}" font-size="12" font-weight="600">${escapeSlideHtml(label)}</text>` : ""}</svg>`;
	}
	if (element.type === "card" || element.type === "box") {
		const card = element.type === "card";
		const part = (
			name: string,
			value: string | undefined,
			style: Record<string, string | number | undefined>,
		) =>
			value
				? `<div data-slide-part="${name}" style="${slideCss(style)}">${text(value)}</div>`
				: "";
		return `<div style="display:flex;flex-direction:column;gap:${length(card ? 12 : 6)};height:100%;${card ? "" : "justify-content:center"}">${part("eyebrow", props?.eyebrow, { fontSize: length(10), fontWeight: 600, lineHeight: 1.2, color: slideTone("accent", organization).color, textTransform: "uppercase", letterSpacing: length(0.5) })}${part("title", props?.title ?? element.text, { fontSize: length(card ? 18 : 16), fontWeight: 600, lineHeight: 1.3, color: element.style.color ?? slideTone("neutral", organization).color })}${part("body", props?.body, { fontSize: length(card ? 15 : 14), fontWeight: 400, lineHeight: 1.5, color: element.style.color ?? "#747474", whiteSpace: "pre-wrap" })}</div>`;
	}
	if (element.type === "bullet") {
		const compact = props?.compact;
		const color = slideTone("accent", organization).color;
		return `<div role="list" style="display:flex;flex-direction:column;gap:${length(compact ? 8 : 10)}">${(
			element.text ?? ""
		)
			.split("\n")
			.map(slideBulletLine)
			.filter((item) => item.text)
			.map(
				({ level, text: item }) =>
					`<div role="listitem" style="display:flex;align-items:flex-start;gap:${length(12)};margin-left:${length(level * 24)}"><span aria-hidden="true" style="${slideCss({ width: length(6), height: length(6), flex: `0 0 ${length(6)}`, marginTop: length((element.style.fontSize ?? (compact ? 17 : 19)) * 0.4), borderRadius: "50%", background: color })}"></span><div style="${slideCss({ flex: "1", minWidth: "0", fontSize: length(element.style.fontSize ?? (compact ? 17 : 19)), lineHeight: element.style.lineHeight ?? (compact ? 1.45 : 1.5) })}">${text(item)}</div></div>`,
			)
			.join("")}</div>`;
	}
	const body = text(element.text ?? "");
	// Keep plain text and inline bold in one flex item when vertically aligned.
	return element.style.verticalAlign ? `<div>${body}</div>` : body;
}

/** The deck logo slide `index` shows: none on the first slide unless asked. */
export function slideDeckLogo(
	deck: Pick<OsPresentationDeck, "logo"> | undefined,
	index: number,
): OsPresentationLogo | undefined {
	const logo = deck?.logo;
	return logo && (index > 0 || logo.showOnCover) ? logo : undefined;
}

export function slideBrandElements(
	theme?: OsPresentationTheme,
	index?: number,
): OsPresentationElement[] {
	const text = (
		id: string,
		value: string,
		x: number,
		width: number,
		align: "left" | "right",
	): OsPresentationElement => ({
		id,
		type: "text",
		x,
		y: 636,
		width,
		height: 25,
		text: value,
		style: {
			fontSize: 14,
			fontFamily: theme?.bodyFont,
			color: theme?.foreground,
			textAlign: align,
		},
	});
	return [
		...(theme?.footer
			? [text("brand-footer", theme.footer, 32, 1020, "left")]
			: []),
		...(theme?.slideNumbers && index !== undefined
			? [text("brand-slide-number", String(index + 1), 1090, 78, "right")]
			: []),
	];
}

/**
 * A slide's background layers, and the deck logo when given. The logo is
 * drawn above the slide's elements, in its corner.
 */
export function slideBackgroundMarkup(
	slide: OsPresentationCanvasSlide,
	sizing: "canvas" | "pixels" = "canvas",
	organization: PresentationAppearance = {},
	logo?: OsPresentationLogo,
	brand?: { theme?: OsPresentationTheme; index: number },
): string {
	const length =
		sizing === "pixels"
			? (value: number) => `${value}px`
			: presentationCanvasLength;
	const source = slideImageSource(slide.backgroundImage);
	let markup = source
		? `<img alt="" src="${escapeSlideHtml(source)}" draggable="false" style="position:absolute;inset:0;width:100%;height:100%;object-fit:cover;pointer-events:none">`
		: "";
	if (slide.dotGridOpacity)
		markup += `<div data-slide-background="dots" style="${slideCss({ position: "absolute", inset: "0", pointerEvents: "none", opacity: slide.dotGridOpacity, backgroundImage: `radial-gradient(${slideTone("neutral", organization).color} 1px, transparent 1px)`, backgroundSize: `${length(20)} ${length(20)}` })}"></div>`;
	if (slide.insetSurface)
		markup += `<div data-slide-background="inset" style="${slideCss({ position: "absolute", pointerEvents: "none", inset: length(slide.insetSurface.inset), background: slide.insetSurface.color, borderRadius: length(slide.insetSurface.radius) })}"></div>`;
	const logoSource = slideImageSource(logo?.src);
	if (logo && logoSource) {
		const [vertical, horizontal] = (logo.position ?? "top-right").split("-");
		markup += `<img data-slide-logo alt="${escapeSlideHtml(logo.alt ?? "Logo")}" src="${escapeSlideHtml(logoSource)}" draggable="false" style="${slideCss({ position: "absolute", zIndex: 1, [vertical!]: length(28), [horizontal!]: length(32), height: length(36), maxWidth: length(240), width: "auto", objectFit: "contain", pointerEvents: "none" })}">`;
	}
	for (const element of slideBrandElements(brand?.theme, brand?.index))
		markup += `<div style="${slideCss({ ...slideElementStyle(element, sizing, organization), position: "absolute", zIndex: 1, pointerEvents: "none" })}">${escapeSlideHtml(element.text ?? "")}</div>`;
	return markup;
}

/** Move or resize explicit arrow endpoints with the element's ordinary box. */
export function slideElementGeometry(
	element: OsPresentationElement,
	next: OsPresentationElement,
): OsPresentationElement {
	if (
		element.type !== "arrow" ||
		(!element.props?.from && !element.props?.to) ||
		next.props !== element.props
	)
		return next;
	const { from, to } = slideArrowEndpoints(element);
	const point = ({ x, y }: { x: number; y: number }) => ({
		x: Math.max(
			OS_SLIDE_MIN_X,
			Math.min(
				OS_SLIDE_MAX_X,
				next.x + ((x - element.x) * next.width) / element.width,
			),
		),
		y: Math.max(
			OS_SLIDE_MIN_Y,
			Math.min(
				OS_SLIDE_MAX_Y,
				next.y + ((y - element.y) * next.height) / element.height,
			),
		),
	});
	return {
		...next,
		props: { ...next.props, from: point(from), to: point(to) },
	};
}
