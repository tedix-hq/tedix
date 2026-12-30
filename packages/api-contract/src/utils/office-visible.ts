import {
	attr,
	childElements,
	descendants,
	firstChild,
	firstDescendant,
	localName,
	xmlText,
	type XmlElement,
} from "./office-xml";

const on = (element: XmlElement | undefined) =>
	!!element && !/^(0|false|off)$/i.test(attr(element, "val") ?? "");

/** Styles whose text Word hides, unless the text itself says otherwise. */
export function hiddenWordStyles(styles: XmlElement) {
	const byId = new Map<string, XmlElement>();
	for (const style of descendants(styles, "style"))
		byId.set(attr(style, "styleId") ?? "", style);
	return (reference: XmlElement | undefined): boolean => {
		let style = reference && byId.get(attr(reference, "val") ?? "");
		for (let depth = 0; style && depth < 20; depth++) {
			const properties = firstChild(style, "rPr");
			const vanish = properties && firstChild(properties, "vanish");
			if (vanish) return on(vanish);
			const base = firstChild(style, "basedOn");
			style = base && byId.get(attr(base, "val") ?? "");
		}
		return false;
	};
}

export function hiddenWordRun(
	run: XmlElement,
	lineHidden: boolean,
	styleHides: ReturnType<typeof hiddenWordStyles>,
) {
	const properties = firstChild(run, "rPr");
	const vanish = properties && firstChild(properties, "vanish");
	const style = properties && firstChild(properties, "rStyle");
	return vanish ? on(vanish) : lineHidden || styleHides(style);
}

const has = (element: XmlElement, ...names: string[]) =>
	names.some((name) => firstDescendant(element, name));
const showsText = (element: XmlElement) =>
	["t", "delText"].some((name) =>
		[...descendants(element, name)].some((text) => xmlText(text).trim()),
	);
const PICTURES = ["pic", "chart", "imagedata"];

/** What a hidden run still tells about the text around it. */
const STRUCTURE = new Set([
	"rPr",
	"fldChar",
	"instrText",
	"commentReference",
	"annotationRef",
]);

/**
 * Word text as a reader of the file sees it: without hidden text, and with
 * the text of each text box once, after the paragraph the box belongs to.
 */
export function visibleWord(root: XmlElement, styles: XmlElement) {
	const styleHides = hiddenWordStyles(styles);
	let hidden = 0;
	let textBoxes = 0;
	const visit = (
		element: XmlElement,
		lineHidden: boolean,
		deleted: boolean,
		boxes: XmlElement["children"],
	): XmlElement => {
		const children: XmlElement["children"] = [];
		for (const child of element.children) {
			if (typeof child === "string") {
				children.push(child);
				continue;
			}
			const name = localName(child.name);
			if (name === "AlternateContent") {
				// Both say the same; an old picture may be all we can read.
				const choice = firstChild(child, "Choice");
				const fallback = firstChild(child, "Fallback");
				const picked =
					choice &&
					!(
						fallback &&
						!has(choice, "txbxContent", ...PICTURES) &&
						has(fallback, ...PICTURES)
					)
						? choice
						: fallback;
				if (picked)
					children.push(...visit(picked, lineHidden, deleted, boxes).children);
			} else if (name === "tr") {
				const properties = firstChild(child, "trPr");
				if (properties && on(firstChild(properties, "hidden"))) hidden++;
				else children.push(visit(child, false, deleted, boxes));
			} else if (name === "p") {
				const properties = firstChild(child, "pPr");
				const before = hidden;
				const own: XmlElement["children"] = [];
				const line = visit(
					child,
					styleHides(properties && firstChild(properties, "pStyle")),
					deleted,
					own,
				);
				const removed = hidden > before;
				if (removed) hidden = before + 1;
				if (
					!removed ||
					has(line, "sectPr", "drawing", "pict", "fldChar") ||
					showsText(line)
				)
					children.push(line);
				children.push(...own);
			} else if (name === "r") {
				if (hiddenWordRun(child, lineHidden, styleHides)) {
					const rest = childElements(child).filter((part) =>
						STRUCTURE.has(localName(part.name)),
					);
					if (showsText(child) || has(child, "drawing", "pict")) hidden++;
					children.push({ ...child, children: rest });
				} else children.push(visit(child, lineHidden, deleted, boxes));
			} else if (
				(name === "drawing" || name === "pict") &&
				has(child, "txbxContent")
			) {
				const strip = (part: XmlElement): XmlElement => ({
					...part,
					children: part.children.flatMap<XmlElement | string>((inner) => {
						if (typeof inner === "string") return [inner];
						if (localName(inner.name) !== "txbxContent") return [strip(inner)];
						if (deleted) return [];
						const text = visit(inner, false, false, boxes);
						if (showsText(text)) {
							textBoxes++;
							boxes.push(...text.children);
						}
						return [];
					}),
				});
				const shape = strip(child);
				if (has(shape, ...PICTURES)) children.push(shape);
			} else
				children.push(
					visit(
						child,
						lineHidden,
						deleted || name === "del" || name === "moveFrom",
						boxes,
					),
				);
		}
		return { ...element, children };
	};
	const visible = visit(root, false, false, []);
	return { visible, hidden, textBoxes };
}

const SHAPES = new Set(["sp", "pic", "graphicFrame", "grpSp", "cxnSp"]);

/** A slide without the shapes its author hid in PowerPoint. */
export function visibleSlide(root: XmlElement) {
	let hidden = 0;
	const visit = (element: XmlElement): XmlElement => ({
		...element,
		children: element.children.flatMap<XmlElement | string>((child) => {
			if (typeof child === "string") return [child];
			if (SHAPES.has(localName(child.name))) {
				const own = childElements(child).find((part) =>
					/^nv\w*Pr$/.test(localName(part.name)),
				);
				const properties = own && firstChild(own, "cNvPr");
				if (
					properties &&
					/^(1|true|on)$/i.test(attr(properties, "hidden") ?? "")
				) {
					hidden++;
					return [];
				}
			}
			return [visit(child)];
		}),
	});
	return { visible: visit(root), hidden };
}
