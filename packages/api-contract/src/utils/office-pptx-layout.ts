import type {
	OsPresentationElement,
	OsSlideConnectorAttachment,
} from "../schemas/os-output-presentation";
import {
	OS_SLIDE_MAX_X,
	OS_SLIDE_MAX_Y,
	OS_SLIDE_MIN_X,
	OS_SLIDE_MIN_Y,
} from "./os-output-limits";
import { visibleSlide } from "./office-visible";
import {
	attr,
	childElements,
	firstChild,
	firstDescendant,
	folder,
	localName,
	parseXml,
	relationships,
	relsPath,
	xmlText,
	type XmlElement,
} from "./office-xml";
import type { ZipReader } from "./office-zip";
import { writeSlideLink } from "./presentation-links";

type Style = OsPresentationElement["style"];
type Point = { x: number; y: number };
type Transform = (point: Point) => Point;
type Box = Pick<OsPresentationElement, "x" | "y" | "width" | "height">;
type Located = { shape: XmlElement; project: Transform };

const child = (node: XmlElement | undefined, name: string) =>
	node && firstChild(node, name);
const value = (node: XmlElement | undefined, name: string) =>
	node && attr(node, name);
const number = (node: XmlElement | undefined, name: string) => {
	const result = Number(value(node, name));
	return Number.isFinite(result) ? result : undefined;
};
const clamp = (n: number, min: number, max: number) =>
	Math.max(min, Math.min(max, n));
const canvasNumber = (value: number) => Math.round(value * 1_000) / 1_000;
const flag = (val: string | undefined) => /^(1|true)$/i.test(val ?? "");
const point = (
	node: XmlElement | undefined,
	horizontal: string,
	vertical: string,
) => {
	const x = number(node, horizontal);
	const y = number(node, vertical);
	return x === undefined || y === undefined ? undefined : { x, y };
};

export function slidePlaceholder(shape: XmlElement) {
	const properties = childElements(shape).find((node) =>
		localName(node.name).startsWith("nv"),
	);
	return child(child(properties, "nvPr"), "ph");
}

function nonVisual(shape: XmlElement) {
	const properties = childElements(shape).find((node) =>
		localName(node.name).startsWith("nv"),
	);
	return child(properties, "cNvPr");
}

export const slideShapeId = (shape: XmlElement) =>
	value(nonVisual(shape), "id");

export function attachSlideConnectors(
	connectors: Map<OsPresentationElement, XmlElement>,
	placedShapes: Map<string, OsPresentationElement>,
) {
	for (const [element, source] of connectors) {
		const connections = child(child(source, "nvCxnSpPr"), "cNvCxnSpPr");
		const attach = (tag: string): OsSlideConnectorAttachment | undefined => {
			const ref = child(connections, tag);
			const shape = placedShapes.get(value(ref, "id") ?? "");
			const index = number(ref, "idx");
			if (!shape || index === undefined) return undefined;
			const side = (["top", "left", "bottom", "right"] as const)[
				index / (shape.props?.kind === "ellipse" ? 2 : 1)
			];
			return side ? { shapeId: shape.id, side } : undefined;
		};
		const line = child(shapeProperties(source), "ln");
		const start = value(child(line, "headEnd"), "type");
		const end = value(child(line, "tailEnd"), "type");
		const reverse = start && start !== "none" && (!end || end === "none");
		const fromAttachment = attach(reverse ? "endCxn" : "stCxn");
		const toAttachment = attach(reverse ? "stCxn" : "endCxn");
		if (fromAttachment || toAttachment)
			element.props = { ...element.props, fromAttachment, toAttachment };
	}
}

const shapeProperties = (shape: XmlElement) => child(shape, "spPr");
const transformOf = (shape: XmlElement) =>
	child(shapeProperties(shape), "xfrm") ?? child(shape, "xfrm");

function orient(xfrm: XmlElement, origin: Point, size: Point): Transform {
	const angle = ((number(xfrm, "rot") ?? 0) * Math.PI) / 10_800_000;
	const sin = Math.sin(angle);
	const cos = Math.cos(angle);
	const cx = origin.x + size.x / 2;
	const cy = origin.y + size.y / 2;
	const flipX = flag(attr(xfrm, "flipH")) ? -1 : 1;
	const flipY = flag(attr(xfrm, "flipV")) ? -1 : 1;
	return ({ x, y }) => ({
		x: cx + (x - cx) * flipX * cos - (y - cy) * flipY * sin,
		y: cy + (x - cx) * flipX * sin + (y - cy) * flipY * cos,
	});
}

function groupProjection(group: XmlElement, parent: Transform): Transform {
	const xfrm = child(child(group, "grpSpPr"), "xfrm");
	const origin = point(child(xfrm, "off"), "x", "y");
	const size = point(child(xfrm, "ext"), "cx", "cy");
	const innerOrigin = point(child(xfrm, "chOff"), "x", "y");
	const innerSize = point(child(xfrm, "chExt"), "cx", "cy");
	if (
		!xfrm ||
		!origin ||
		!size ||
		!innerOrigin ||
		!innerSize?.x ||
		!innerSize.y
	)
		return parent;
	const apply = orient(xfrm, origin, size);
	return ({ x, y }) =>
		parent(
			apply({
				x: origin.x + ((x - innerOrigin.x) * size.x) / innerSize.x,
				y: origin.y + ((y - innerOrigin.y) * size.y) / innerSize.y,
			}),
		);
}

/** Shape tree order is paint order. */
export function* slideShapes(
	tree: XmlElement | undefined,
	project: Transform = (point) => point,
): Generator<Located> {
	if (!tree) return;
	for (const shape of childElements(tree)) {
		const kind = localName(shape.name);
		if (kind === "grpSp")
			yield* slideShapes(shape, groupProjection(shape, project));
		else if (kind === "AlternateContent")
			yield* slideShapes(
				child(shape, "Fallback") ?? child(shape, "Choice"),
				project,
			);
		else if (["sp", "pic", "graphicFrame", "cxnSp"].includes(kind))
			yield { shape, project };
	}
}

export const slideTree = (part: XmlElement | undefined) =>
	child(child(part, "cSld"), "spTree");

export function presentationCanvasScale(
	presentation: XmlElement,
): Transform | undefined {
	const size = point(firstDescendant(presentation, "sldSz"), "cx", "cy");
	if (!size || size.x <= 0 || size.y <= 0) return undefined;
	return ({ x, y }) => ({ x: (x / size.x) * 1200, y: (y / size.y) * 675 });
}

function placeholderMatch(
	candidates: Located[],
	source: XmlElement | undefined,
	matchIndex: boolean,
) {
	if (!source) return undefined;
	const index = attr(source, "idx") ?? "0";
	const kind = (node: XmlElement) => {
		const type = attr(node, "type") ?? "obj";
		return type === "ctrTitle" ? "title" : type;
	};
	return (
		candidates.find(({ shape }) => {
			const ph = slidePlaceholder(shape);
			return (
				ph &&
				(matchIndex
					? (attr(ph, "idx") ?? "0") === index &&
						(index !== "0" || kind(ph) === kind(source))
					: kind(ph) === kind(source))
			);
		}) ??
		(!matchIndex &&
		!["title", "dt", "ftr", "hdr", "sldNum"].includes(kind(source))
			? candidates.find(
					({ shape }) => value(slidePlaceholder(shape), "type") === "body",
				)
			: undefined)
	);
}

type Part = { root?: XmlElement; rels: ReturnType<typeof relationships> };
const target = (rels: Part["rels"], kind: string) =>
	[...rels.values()].find((rel) => rel.type.endsWith(`/${kind}`))?.target;

export function slideLayoutReader(
	zip: ZipReader,
	scale: Transform | undefined,
) {
	const cache = new Map<string, Promise<Part>>();
	const read = (path?: string) => {
		if (!path) return Promise.resolve(undefined);
		let loading = cache.get(path);
		if (!loading) {
			loading = Promise.all([zip.text(path), zip.text(relsPath(path))]).then(
				([xml, rels]) => ({
					root: xml
						? childElements(visibleSlide(parseXml(xml)).visible)[0]
						: undefined,
					rels: relationships(rels, folder(path)),
				}),
			);
			cache.set(path, loading);
		}
		return loading;
	};
	return async (slide: XmlElement, rels: Part["rels"]) => {
		const layout = await read(target(rels, "slideLayout"));
		const master = layout && (await read(target(layout.rels, "slideMaster")));
		const theme = master && (await read(target(master.rels, "theme")));
		const slots = [...slideShapes(slideTree(layout?.root), scale)];
		const masterSlots = [...slideShapes(slideTree(master?.root), scale)];
		const scheme = theme?.root && firstDescendant(theme.root, "clrScheme");
		const styles = theme?.root && firstDescendant(theme.root, "fmtScheme");
		const override = child(slide, "clrMapOvr");
		const layoutOverride = child(override, "masterClrMapping")
			? undefined
			: child(child(layout?.root, "clrMapOvr"), "overrideClrMapping");
		const mapping =
			child(override, "overrideClrMapping") ??
			layoutOverride ??
			child(master?.root, "clrMap");
		const schemeColor = (name: string) => {
			const aliases: Record<string, string> = {
				bg1: "lt1",
				bg2: "lt2",
				tx1: "dk1",
				tx2: "dk2",
			};
			return color(
				child(scheme, value(mapping, name) ?? aliases[name] ?? name),
				() => undefined,
			);
		};
		const backgrounds = [slide, layout?.root, master?.root];
		const bg = backgrounds
			.map((part) => child(child(part, "cSld"), "bg"))
			.find(Boolean);
		const bgRef = child(bg, "bgRef");
		const solidBackground =
			color(child(child(bg, "bgPr"), "solidFill"), schemeColor) ??
			referencedColor(bgRef, styles, "fillStyleLst", schemeColor);
		const background = solidBackground ?? schemeColor("bg1");
		return {
			background:
				background && /^#[\da-f]{6}$/.test(background) ? background : undefined,
			unsupportedBackground: !!bg && !solidBackground,
			elements(
				located: Located,
				id: string,
				runLink?: (run: XmlElement) => string | undefined,
			) {
				const ph = slidePlaceholder(located.shape);
				const slot = placeholderMatch(slots, ph, true);
				const masterSlot = placeholderMatch(
					masterSlots,
					(slot && slidePlaceholder(slot.shape)) ?? ph,
					false,
				);
				const sources = [located, slot, masterSlot].filter(
					(source) => source !== undefined,
				);
				const geometry = scale && sources.map(geometryOf).find(Boolean);
				if (!geometry) return undefined;
				const { box, rotation, vector, unit } = geometry;
				const shape = located.shape;
				const kind = localName(shape.name);
				const properties = sources.map(({ shape }) => shapeProperties(shape));
				const preset = properties
					.map((props) => value(child(props, "prstGeom"), "prst"))
					.find(Boolean);
				const styleRefs = sources.map(({ shape }) => child(shape, "style"));
				const reference = (tag: string) =>
					styleRefs.map((item) => child(item, tag)).find(Boolean);
				const fill = properties.map(fillOf).find(Boolean);
				const line = properties
					.map((props) => child(props, "ln"))
					.find(Boolean);
				const lineRef = reference("lnRef");
				const lineStyle = referencedStyle(lineRef, styles, "lnStyleLst");
				const lineFill = fillOf(line);
				const stroke = lineFill
					? color(lineFill, schemeColor)
					: referencedColor(lineRef, styles, "lnStyleLst", schemeColor);
				const strokeWidth = clamp(
					canvasNumber(
						(number(line, "w") ?? number(lineStyle, "w") ?? 12_700) * unit,
					),
					0,
					24,
				);
				const dash = value(
					child(line, "prstDash") ?? child(lineStyle, "prstDash"),
					"val",
				);
				if (
					kind === "cxnSp" ||
					preset === "line" ||
					preset === "straightConnector1"
				) {
					if (lineFill && localName(lineFill.name) === "noFill") return [];
					const tip = (name: string) =>
						value(child(line, name) ?? child(lineStyle, name), "type");
					const end = tip("tailEnd");
					const start = tip("headEnd");
					const hasEnd = !!end && end !== "none";
					const hasStart = !!start && start !== "none";
					const [a, b] = vector;
					const [from, to] = hasStart && !hasEnd ? [b, a] : [a, b];
					return [
						{
							...box,
							id,
							type: "arrow" as const,
							style: {},
							props: {
								from: boundedPoint(from),
								to: boundedPoint(to),
								color: stroke ?? schemeColor("tx1") ?? "#000000",
								strokeWidth: Math.max(0.5, strokeWidth),
								dashed: !!dash && dash !== "solid",
								...(!hasEnd && !hasStart ? { arrowhead: "none" as const } : {}),
							},
						},
					];
				}
				const style: Style = { rotation };
				if (kind !== "sp")
					return [{ ...box, id, type: "text" as const, style }];
				style.background = fill
					? color(fill, schemeColor)
					: referencedColor(
							reference("fillRef"),
							styles,
							"fillStyleLst",
							schemeColor,
						);
				if (stroke && strokeWidth) {
					style.borderColor = stroke;
					style.borderWidth = strokeWidth;
					style.borderStyle =
						dash?.includes("Dot") || dash === "dot"
							? "dotted"
							: dash && dash !== "solid"
								? "dashed"
								: "solid";
				}
				if (preset === "roundRect") {
					const adjust = child(
						child(
							properties.find((props) => child(props, "prstGeom")),
							"prstGeom",
						),
						"avLst",
					);
					const radius = Number(
						value(child(adjust, "gd"), "fmla")?.match(/^val (\d+)$/)?.[1] ??
							16_667,
					);
					style.borderRadius = clamp(
						(Math.min(box.width, box.height) * radius) / 100_000,
						0,
						200,
					);
				}
				const fontRef = reference("fontRef");
				const role =
					value(ph, "type") ??
					(slot && value(slidePlaceholder(slot.shape), "type"));
				const title = role === "title" || role === "ctrTitle";
				const defaults = child(
					child(master?.root, "txStyles"),
					title ? "titleStyle" : ph ? "bodyStyle" : "otherStyle",
				);
				const fontColor =
					color(fontRef, schemeColor) ?? schemeColor("tx1") ?? "#000000";
				const font = (major: boolean) =>
					value(
						child(
							theme?.root &&
								firstDescendant(theme.root, major ? "majorFont" : "minorFont"),
							"latin",
						),
						"typeface",
					);
				return textElements(
					sources,
					{
						...box,
						id,
						style,
						type: title
							? "title"
							: role === "subTitle"
								? "subtitle"
								: ph ||
									  flag(
											value(child(child(shape, "nvSpPr"), "cNvSpPr"), "txBox"),
									  )
									? "text"
									: "shape",
						...(preset === "ellipse"
							? { props: { kind: "ellipse" as const } }
							: {}),
					},
					unit,
					defaults,
					schemeColor,
					fontColor,
					font,
					value(fontRef, "idx") === "major" || title,
					runLink,
				);
			},
		};
	};
}

function boundedPoint({ x, y }: Point) {
	return {
		x: clamp(canvasNumber(x), OS_SLIDE_MIN_X, OS_SLIDE_MAX_X),
		y: clamp(canvasNumber(y), OS_SLIDE_MIN_Y, OS_SLIDE_MAX_Y),
	};
}

function geometryOf({ shape, project }: Located) {
	const xfrm = transformOf(shape);
	const origin = point(child(xfrm, "off"), "x", "y");
	const size = point(child(xfrm, "ext"), "cx", "cy");
	if (!xfrm || !origin || !size || size.x < 0 || size.y < 0) return undefined;
	const orientPoint = orient(xfrm, origin, size);
	const start = project(orientPoint(origin));
	const end = project(
		orientPoint({ x: origin.x + size.x, y: origin.y + size.y }),
	);
	const right = project(orientPoint({ x: origin.x + size.x, y: origin.y }));
	const down = project(orientPoint({ x: origin.x, y: origin.y + size.y }));
	const horizontal = Math.hypot(right.x - start.x, right.y - start.y);
	const vertical = Math.hypot(down.x - start.x, down.y - start.y);
	if (
		![horizontal, vertical, start.x, start.y, end.x, end.y].every(
			Number.isFinite,
		)
	)
		return undefined;
	const width = clamp(
		canvasNumber(horizontal),
		1,
		OS_SLIDE_MAX_X - OS_SLIDE_MIN_X,
	);
	const height = clamp(
		canvasNumber(vertical),
		1,
		OS_SLIDE_MAX_Y - OS_SLIDE_MIN_Y,
	);
	const verticalUnit = project({ x: 0, y: 914_400 });
	const originUnit = project({ x: 0, y: 0 });
	const unit =
		Math.hypot(verticalUnit.x - originUnit.x, verticalUnit.y - originUnit.y) /
		914_400;
	const flip = flag(attr(xfrm, "flipH")) ? -1 : 1;
	const rotation =
		(Math.atan2((right.y - start.y) * flip, (right.x - start.x) * flip) * 180) /
		Math.PI;
	return {
		box: {
			...boundedPoint({
				x: (start.x + end.x - width) / 2,
				y: (start.y + end.y - height) / 2,
			}),
			width,
			height,
		},
		vector: [start, end] as const,
		rotation: Math.abs(rotation) > 0.001 ? rotation : undefined,
		unit,
	};
}

type Scheme = (name: string) => string | undefined;

function color(
	node: XmlElement | undefined,
	scheme: Scheme,
): string | undefined {
	const spec = node && childElements(node)[0];
	if (!spec) return undefined;
	const key = attr(spec, "val") ?? "";
	const kind = localName(spec.name);
	const rgb =
		kind === "schemeClr"
			? scheme(key)?.slice(1)
			: kind === "sysClr"
				? attr(spec, "lastClr")
				: kind === "srgbClr"
					? key
					: undefined;
	if (!rgb || !/^[\da-f]{6}$/i.test(rgb)) return undefined;
	let channels = (rgb.match(/../g) ?? []).map((hex) => parseInt(hex, 16) / 255);
	let alpha = 1;
	for (const transform of childElements(spec)) {
		const amount = clamp((number(transform, "val") ?? 0) / 100_000, 0, 1);
		const type = localName(transform.name);
		if (type === "alpha") alpha = amount;
		if (type === "tint")
			channels = channels.map((channel) => 1 - (1 - channel) * amount);
		if (type === "shade")
			channels = channels.map((channel) => channel * amount);
		if (type === "lumMod" || type === "lumOff") {
			const light = (Math.max(...channels) + Math.min(...channels)) / 2;
			const next = clamp(
				type === "lumMod" ? light * amount : light + amount,
				0,
				1,
			);
			const scale =
				light > 0 && light < 1
					? Math.min(next, 1 - next) / Math.min(light, 1 - light)
					: 0;
			channels = channels.map((channel) => next + (channel - light) * scale);
		}
	}
	if (alpha !== 1) channels.push(alpha);
	return `#${channels
		.map((channel) =>
			Math.round(clamp(channel, 0, 1) * 255)
				.toString(16)
				.padStart(2, "0"),
		)
		.join("")}`;
}

function fillOf(properties: XmlElement | undefined) {
	return (
		properties &&
		childElements(properties).find((node) =>
			[
				"solidFill",
				"noFill",
				"gradFill",
				"blipFill",
				"pattFill",
				"grpFill",
			].includes(localName(node.name)),
		)
	);
}

function referencedStyle(
	ref: XmlElement | undefined,
	theme: XmlElement | undefined,
	list: string,
) {
	const index = number(ref, "idx") ?? 0;
	const group = child(
		theme,
		index >= 1001 && list === "fillStyleLst" ? "bgFillStyleLst" : list,
	);
	return (
		group && childElements(group)[index >= 1001 ? index - 1001 : index - 1]
	);
}

function referencedColor(
	ref: XmlElement | undefined,
	theme: XmlElement | undefined,
	list: string,
	scheme: Scheme,
) {
	if (!ref || number(ref, "idx") === 0 || number(ref, "idx") === 1000)
		return undefined;
	const style = referencedStyle(ref, theme, list);
	const fallback = color(ref, scheme);
	const fill = list === "lnStyleLst" ? fillOf(style) : style;
	return fill
		? color(fill, (name) => (name === "phClr" ? fallback : scheme(name)))
		: fallback;
}

function textElements(
	sources: Located[],
	base: OsPresentationElement,
	unit: number,
	defaults: XmlElement | undefined,
	scheme: Scheme,
	fallbackColor: string,
	font: (major: boolean) => string | undefined,
	major: boolean,
	runLink?: (run: XmlElement) => string | undefined,
): OsPresentationElement[] {
	const bodies = sources.map(({ shape }) => child(shape, "txBody"));
	const own = bodies[0];
	if (!own) return base.type === "shape" ? [base] : [];
	const bodyProperties = bodies.map((body) => child(body, "bodyPr"));
	const bodyValue = (key: string) =>
		bodyProperties.map((body) => value(body, key)).find((v) => v !== undefined);
	const anchor = bodyValue("anchor");
	const verticalAlign =
		anchor === "ctr" ? "middle" : anchor === "b" ? "bottom" : "top";
	const padding = clamp(
		Number(bodyValue("lIns") ?? 91_440) * unit || 0,
		0,
		200,
	);
	const paragraphs = childElements(own, "p");
	const lines = paragraphs.map((p) => {
		const direct = child(p, "pPr");
		const level = clamp(Math.floor(number(direct, "lvl") ?? 0), 0, 8);
		const listLevel = `lvl${level + 1}pPr`;
		const inherited = [
			direct,
			...bodies.flatMap((body, index) => [
				child(child(body, "lstStyle"), listLevel),
				...(index && body ? [child(child(body, "p"), "pPr")] : []),
			]),
			child(defaults, listLevel),
		];
		const runs = childElements(p).filter((run) =>
			["r", "fld", "br"].includes(localName(run.name)),
		);
		const runDefaults = inherited.map((props) => child(props, "defRPr"));
		const runValue = (run: XmlElement | undefined, key: string) =>
			value(child(run, "rPr"), key) ??
			runDefaults
				.map((props) => value(props, key))
				.find((v) => v !== undefined);
		const textRuns = runs.map((run) => ({
			run,
			text:
				localName(run.name) === "br" ? "\n" : xmlText(child(run, "t") ?? run),
			bold: flag(runValue(run, "b")),
		}));
		const first =
			textRuns.find(({ text }) => text.trim())?.run ?? child(p, "endParaRPr");
		const bold =
			textRuns.some(({ text }) => text.trim()) &&
			textRuns.every((part) => !part.text.trim() || part.bold);
		let text = "";
		let linkedText = "";
		let href: string | undefined;
		let boldText = "";
		const flush = () => {
			linkedText += boldText.replace(/[^*\n]+/g, (part) =>
				part.trim() ? `**${part}**` : part,
			);
			boldText = "";
		};
		for (const part of textRuns) {
			const target = /[^\r\n]/.test(part.text)
				? runLink?.(part.run)
				: undefined;
			if (target !== href) {
				flush();
				text += href ? writeSlideLink(linkedText, href) : linkedText;
				linkedText = "";
				href = target;
			}
			if (part.bold && !bold) boldText += part.text;
			else {
				flush();
				linkedText += part.text;
			}
		}
		flush();
		text += href ? writeSlideLink(linkedText, href) : linkedText;
		const marker = inherited
			.flatMap((props) => (props ? childElements(props) : []))
			.find((prop) =>
				["buNone", "buChar", "buAutoNum", "buBlip"].includes(
					localName(prop.name),
				),
			);
		const bullet = !!marker && localName(marker.name) !== "buNone";
		if (bullet && text.trim())
			text = "\t".repeat(level) + text.replaceAll("\n", " ");
		const alignment = inherited
			.map((props) => value(props, "algn"))
			.find(Boolean);
		const runStyles = [child(first, "rPr"), ...runDefaults];
		const fontName = runStyles
			.map((props) => value(child(props, "latin"), "typeface"))
			.find(Boolean);
		const fontSize = clamp(
			canvasNumber(
				(Number(runValue(first, "sz")) || (major ? 3200 : 1800)) * 127 * unit,
			),
			8,
			180,
		);
		const spacing = inherited
			.map((props) => child(props, "lnSpc"))
			.find(Boolean);
		const ratio = (number(child(spacing, "spcPct"), "val") ?? 0) / 100_000;
		const points = (number(child(spacing, "spcPts"), "val") ?? 0) * 127 * unit;
		return {
			text,
			bullet,
			style: {
				fontSize,
				fontWeight: bold ? ("bold" as const) : ("normal" as const),
				fontFamily: (fontName?.startsWith("+")
					? font(fontName.startsWith("+mj"))
					: (fontName ?? font(major))
				)?.slice(0, 120),
				color:
					runStyles
						.map((props) => color(child(props, "solidFill"), scheme))
						.find(Boolean) ?? fallbackColor,
				textAlign:
					alignment === "ctr"
						? ("center" as const)
						: alignment === "r"
							? ("right" as const)
							: ("left" as const),
				lineHeight: ratio || points / fontSize || 1.15,
			},
		};
	});
	if (!lines.some(({ text }) => text.trim()))
		return base.type === "shape" ||
			base.style.background ||
			base.style.borderColor
			? [base]
			: [];
	const groups: Array<{ line: (typeof lines)[number]; text: string[] }> = [];
	for (const line of lines) {
		const last = groups.at(-1);
		if (
			last &&
			last.line.bullet === line.bullet &&
			JSON.stringify(last.line.style) === JSON.stringify(line.style)
		)
			last.text.push(line.text);
		else groups.push({ line, text: [line.text] });
	}
	const format = (group: (typeof groups)[number]) => ({
		type: group.line.bullet ? ("bullet" as const) : base.type,
		text: group.text.join("\n"),
		style: group.line.style,
	});
	const one = groups[0]!;
	if (
		groups.length === 1 &&
		(!one.line.bullet || base.props?.kind !== "ellipse")
	)
		return [
			{
				...base,
				...format(one),
				style: { ...base.style, ...one.line.style, padding, verticalAlign },
			},
		];
	// Mixed list/plain paragraphs or paragraph styles use adjacent text boxes.
	// Keep a drawn shape underneath them so its fill and border stay whole.
	const elements: OsPresentationElement[] = [];
	if (base.type === "shape" || base.style.background || base.style.borderColor)
		elements.push({ ...base, type: "shape" });
	const heights = groups.map(
		({ text, line }) =>
			text.reduce((count, value) => count + value.split("\n").length, 0) *
			(line.style.fontSize * line.style.lineHeight + (line.bullet ? 10 : 0)),
	);
	const spare = Math.max(
		0,
		base.height - 2 * padding - heights.reduce((sum, next) => sum + next, 0),
	);
	let y =
		base.y +
		padding +
		(verticalAlign === "middle"
			? spare / 2
			: verticalAlign === "bottom"
				? spare
				: 0);
	for (const [index, group] of groups.entries()) {
		const height = heights[index]!;
		if (group.text.some((text) => text.trim()))
			elements.push({
				id: `${base.id}-text-${index + 1}`,
				...format(group),
				type: group.line.bullet
					? "bullet"
					: base.type === "shape"
						? "text"
						: base.type,
				...boundedPoint({ x: base.x + padding, y }),
				width: Math.max(1, base.width - 2 * padding),
				height: clamp(height, 1, OS_SLIDE_MAX_Y - OS_SLIDE_MIN_Y),
			});
		y += height;
	}
	return elements;
}
