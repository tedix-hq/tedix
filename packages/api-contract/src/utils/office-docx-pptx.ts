import {
	OS_SLIDE_TABLE_MAX_CELL_CHARS,
	OS_SLIDE_TABLE_MAX_COLUMNS,
	OS_SLIDE_TABLE_MAX_ROWS,
} from "./os-output-limits";
import type {
	OFFICE_READ_LIMITS,
	OfficeDocumentBlock,
	OfficeFileContent,
	OfficeSlide,
	OfficeWordChange,
	OfficeWordMark,
	OfficeWordPart,
} from "./office-file-read";
import {
	OS_OUTPUT_COMMENTS_PER_THREAD_MAX,
	type WordCommentReview,
} from "../schemas/os-output-comments";
import { officePictureReader } from "./office-pictures";
import { externalWorkbookLink as externalLink } from "./workbook-links";
import { writeSlideLink } from "./presentation-links";
import { officeChart, slideChartData } from "./office-charts";
import {
	attachSlideConnectors,
	presentationCanvasScale,
	slideLayoutReader,
	slidePlaceholder,
	slideShapeId,
	slideShapes,
	slideTree,
} from "./office-pptx-layout";
import {
	presentationSlideTextLength,
	supportsSlideLink,
	type OsPresentationElement,
	type OsSlideTableCellStyle,
} from "../schemas/os-output-presentation";
import { plainEquations } from "./office-equations";
import { emptyWordField } from "./office-word-field";
import { isOfficeDefaultFont, wordFonts } from "./office-word-fonts";
import { wordFooter } from "./office-word-footer";
import { wordHeader, wordSections } from "./office-word-header";
import { wordNumbering } from "./office-word-numbering";
import { wordColors } from "./office-word-colors";
import {
	inspectWordRevisions,
	markedChange,
	plainMoves,
	projectWordRevisions,
} from "./office-word-revisions";
import {
	OS_SLIDE_MAX_ELEMENTS,
	OS_SLIDE_MAX_TEXT_CHARS,
} from "./os-output-limits";
import {
	attr,
	childElements,
	descendants,
	firstChild,
	firstDescendant,
	folder,
	localName,
	parseXml,
	relationshipId,
	relationships,
	relsPath,
	xmlText,
	type XmlElement,
} from "./office-xml";
import { visibleSlide, visibleWord } from "./office-visible";
import type { ZipReader } from "./office-zip";

function paragraphText(paragraph: XmlElement): string {
	let text = "";
	const walk = (element: XmlElement) => {
		for (const child of childElements(element)) {
			const local = localName(child.name);
			if (local === "t") text += xmlText(child);
			else if (local === "tab") text += "\t";
			else if (local === "br" || local === "cr") text += "\n";
			else if (local !== "del" && local !== "instrText" && local !== "pPr")
				walk(child);
		}
	};
	walk(paragraph);
	return text;
}

async function readWordComments(
	zip: ZipReader,
	rels: ReturnType<typeof relationships>,
) {
	const part = (type: string) =>
		[...rels.values()].find((rel) => rel.type.endsWith(`/${type}`))?.target;
	const target = part("comments");
	const xml = target && (await zip.text(target));
	const comments = new Map<string, WordCommentReview>();
	if (!xml) return comments;

	const extendedPart = part("commentsExtended");
	const extendedXml = extendedPart && (await zip.text(extendedPart));
	const status = new Map<string, { parent?: string; done: boolean }>();
	if (extendedXml)
		for (const entry of descendants(parseXml(extendedXml), "commentEx")) {
			const id = attr(entry, "paraId")?.toLowerCase();
			if (id)
				status.set(id, {
					parent: attr(entry, "paraIdParent")?.toLowerCase(),
					done: /^(1|true|on)$/i.test(attr(entry, "done") ?? ""),
				});
		}
	const byParagraph = new Map<string, WordCommentReview>();
	const replies: { parent: string; message: WordCommentReview }[] = [];
	for (const comment of descendants(
		projectWordRevisions(parseXml(xml)),
		"comment",
	)) {
		const id = attr(comment, "id");
		if (!id || comments.has(id)) continue;
		const paragraphs = [...descendants(comment, "p")];
		const last = paragraphs.at(-1);
		const paraId = last && attr(last, "paraId")?.toLowerCase();
		const info = paraId && status.get(paraId);
		if (info && info.done) continue;
		const body = paragraphs.map(paragraphText).join("\n").trim();
		const authorName = attr(comment, "author")?.trim() || "Unknown Word author";
		if (!body || body.length > 10_000 || authorName.length > 200) continue;
		const date = Date.parse(attr(comment, "date") ?? "");
		const message = {
			authorName,
			body,
			...(Number.isFinite(date)
				? { createdAt: new Date(date).toISOString() }
				: {}),
		};
		if (info && info.parent) replies.push({ parent: info.parent, message });
		else {
			comments.set(id, message);
			if (paraId) byParagraph.set(paraId, message);
		}
	}
	for (const { parent, message } of replies) {
		const root = byParagraph.get(parent);
		if (
			root &&
			(root.replies?.length ?? 0) < OS_OUTPUT_COMMENTS_PER_THREAD_MAX - 1
		)
			(root.replies ??= []).push(message);
	}
	return comments;
}

function enabled(element: XmlElement | undefined) {
	return !!element && !/^(0|false|off)$/i.test(attr(element, "val") ?? "");
}

/** The size text has here, in Word's half points. */
function halfPoints(properties: XmlElement) {
	const size = firstChild(properties, "sz");
	const value = size && Number(attr(size, "val"));
	return value && value > 0 && value <= 768 ? value : undefined;
}

/** How a line looks by its style, against which its words are compared. */
interface WordLine {
	size?: number;
	color?: string;
	/** The font of the line, and the one its copy has without a mark. */
	font?: string;
	copyFont?: string;
	fonts: ReturnType<typeof wordFonts>;
}

function wordMarks(
	run: XmlElement,
	line: WordLine,
	colors: ReturnType<typeof wordColors>,
) {
	const properties = firstChild(run, "rPr");
	const marks: OfficeWordMark[] = [];
	const font = (properties && line.fonts.run(properties)) ?? line.font;
	if (font && font !== line.copyFont) marks.push(`font:${font}`);
	const size = (properties && halfPoints(properties)) ?? line.size;
	if (size) marks.push(`size:${Math.round((size / 1.5) * 100) / 100}`);
	const paint = properties && colors(properties);
	const color = paint?.color ?? line.color;
	if (color) marks.push(`color:#${color}`);
	if (paint?.highlight) marks.push(`highlight:#${paint.highlight}`);
	if (!properties) return marks;
	if (enabled(firstChild(properties, "b"))) marks.push("bold");
	if (enabled(firstChild(properties, "i"))) marks.push("italic");
	const underline = firstChild(properties, "u");
	if (underline && enabled(underline) && attr(underline, "val") !== "none")
		marks.push("underline");
	if (
		enabled(firstChild(properties, "strike")) ||
		enabled(firstChild(properties, "dstrike"))
	)
		marks.push("strike");
	const raised = firstChild(properties, "vertAlign");
	const at = raised && attr(raised, "val");
	if (at === "superscript" || at === "subscript") marks.push(at);
	return marks;
}

function isRichPart(part: OfficeWordPart) {
	return (
		part.type !== "text" ||
		!!part.marks?.length ||
		!!part.change ||
		part.href !== undefined ||
		!!part.field
	);
}

const CHANGES = [
	["insert", "ins"],
	["delete", "del"],
] as const;

function wordAuthor(tag: XmlElement) {
	const at = attr(tag, "date");
	return {
		author: attr(tag, "author")?.trim() || "Unknown Word author",
		...(at && !Number.isNaN(Date.parse(at)) ? { at } : {}),
	};
}
const wordChange = (
	kind: "insert" | "delete",
	tag: XmlElement,
	around?: OfficeWordChange,
): OfficeWordChange => ({ ...around, [kind]: wordAuthor(tag) });

/** Words as they were before someone formatted them otherwise. */
function runChange(
	run: XmlElement,
	marks: OfficeWordMark[],
	line: WordLine,
	colors: ReturnType<typeof wordColors>,
	around?: OfficeWordChange,
): OfficeWordChange | undefined {
	const properties = firstChild(run, "rPr");
	const change = properties && firstChild(properties, "rPrChange");
	if (!change) return around;
	const was = wordMarks(change, line, colors);
	return was.join() === marks.join()
		? around
		: { ...around, format: { ...wordAuthor(change), marks: was } };
}

/** The change of the mark that ends a paragraph. */
function endChange(paragraph: XmlElement): OfficeWordChange {
	let change: OfficeWordChange = {};
	for (const [kind, tag] of CHANGES) {
		const marked = markedChange(paragraph, tag);
		if (marked) change = wordChange(kind, marked, change);
	}
	return change;
}

const changed = (change: OfficeWordChange | undefined) =>
	change && Object.keys(change).length ? { change } : {};
const sameChange = (a: OfficeWordChange = {}, b: OfficeWordChange = {}) =>
	(["insert", "delete", "format"] as const).every(
		(kind) => JSON.stringify(a[kind]) === JSON.stringify(b[kind]),
	);

function wordLinkTargets(xml: string | null) {
	const targets = new Map<string, string>();
	if (xml)
		for (const rel of descendants(parseXml(xml), "Relationship")) {
			const id = attr(rel, "Id");
			const target = attr(rel, "Target");
			if (
				id &&
				target &&
				attr(rel, "TargetMode") === "External" &&
				attr(rel, "Type")?.endsWith("/hyperlink")
			)
				targets.set(id, target);
		}
	return targets;
}

function webOrMailLink(target: string) {
	if (
		/^(?:https?:\/\/|mailto:)[^\s]+$/i.test(target) &&
		!/[\u0000-\u001f\u007f]/.test(target) &&
		URL.canParse(target)
	)
		return target;
}

/** A HYPERLINK field has one optional address and switches such as \l (bookmark). */
function wordFieldLink(code: string, link: WordLink) {
	const start = /^\s*HYPERLINK(?=\s|$)/i.exec(code);
	if (!start) return;
	const tokens =
		code.slice(start[0].length).match(/"(?:\\.|[^"\\])*"|[^\s"]+/g) ?? [];
	let target: string | undefined;
	let bookmark: string | undefined;
	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i]!;
		switch (token.toLowerCase()) {
			case "\\l":
				bookmark = tokens[++i]?.replace(/^"|"$/g, "");
				break;
			case "\\o":
			case "\\t":
				i++;
				break;
			case "\\m":
			case "\\n":
				break;
			default:
				target ??= token.replace(/^"|"$/g, "");
		}
	}
	return link(target, bookmark);
}

type WordLink = (target?: string, bookmark?: string) => string | null;

async function wordParts(
	paragraph: XmlElement,
	pictures: ReturnType<typeof officePictureReader> | undefined,
	rels: ReturnType<typeof relationships>,
	footnotes: ReadonlyMap<string, string>,
	line: WordLine,
	colors: ReturnType<typeof wordColors>,
	targets: ReadonlyMap<string, string>,
	link: WordLink,
	comments?: ReadonlyMap<string, WordCommentReview>,
) {
	const parts: OfficeWordPart[] = [];
	const properties = firstChild(paragraph, "pPr");
	if (properties && enabled(firstChild(properties, "pageBreakBefore")))
		parts.push({ type: "pageBreak" });
	let field: ReturnType<typeof emptyWordField>;
	const complexFields: { code?: string[]; href?: string | null }[] = [];
	const walk = async (
		element: XmlElement,
		marks: OfficeWordMark[] = [],
		change?: OfficeWordChange,
		hyperlink?: string | null,
	) => {
		for (const child of childElements(element)) {
			const complex = complexFields.at(-1);
			switch (localName(child.name)) {
				case "commentRangeStart":
				case "commentRangeEnd": {
					const id = attr(child, "id");
					const review = id && comments?.get(id);
					if (id && review)
						parts.push({
							type: "commentBoundary",
							id,
							...(localName(child.name) === "commentRangeStart"
								? { review }
								: {}),
						});
					break;
				}
				case "hyperlink": {
					const id = relationshipId(child);
					const href = id
						? link(targets.get(id))
						: link(undefined, attr(child, "anchor"));
					await walk(child, marks, change, href);
					break;
				}
				case "fldSimple": {
					const href = wordFieldLink(attr(child, "instr") ?? "", link);
					await walk(
						child,
						marks,
						change,
						href === undefined ? hyperlink : href,
					);
					break;
				}
				case "fldChar": {
					const kind = attr(child, "fldCharType");
					if (kind === "begin")
						complexFields.push({ code: [], href: complex?.href });
					else if (kind === "separate" && complex?.code) {
						const href = wordFieldLink(complex.code.join(""), link);
						if (href !== undefined) complex.href = href;
						delete complex.code;
					} else if (kind === "end") complexFields.pop();
					break;
				}
				case "instrText":
					complex?.code?.push(xmlText(child));
					break;
				case "sdt": {
					field = emptyWordField(child);
					await walk(child, marks, change, hyperlink);
					field = undefined;
					break;
				}
				case "sdtPr":
					break;
				case "r": {
					const own = wordMarks(child, line, colors);
					await walk(
						child,
						own,
						runChange(child, own, line, colors, change),
						hyperlink,
					);
					break;
				}
				case "ins":
				case "del":
					await walk(
						child,
						marks,
						wordChange(
							localName(child.name) === "ins" ? "insert" : "delete",
							child,
							change,
						),
						hyperlink,
					);
					break;
				case "t":
				case "delText":
				case "tab":
				case "br":
				case "cr": {
					const name = localName(child.name);
					const href = hyperlink === undefined ? complex?.href : hyperlink;
					const linked = href === undefined ? {} : { href };
					// Word can split the name over several runs; the first one is it.
					if (field) {
						if (field.name)
							parts.push({
								type: "text",
								text: field.name,
								field: field.kind,
								...(marks.length ? { marks } : {}),
								...linked,
								...changed(change),
							});
						field.name = "";
						break;
					}
					if (name === "br" && attr(child, "type") === "page")
						parts.push({ type: "pageBreak", ...changed(change) });
					else {
						const text =
							name === "tab"
								? "\t"
								: name === "br" || name === "cr"
									? "\n"
									: xmlText(child);
						const last = parts.at(-1);
						if (
							last?.type === "text" &&
							!last.field &&
							last.href === href &&
							sameChange(last.change, change) &&
							(last.marks?.length ?? 0) === marks.length &&
							marks.every((mark, index) => last.marks?.[index] === mark)
						)
							last.text += text;
						else if (text)
							parts.push({
								type: "text",
								text,
								...(marks.length ? { marks } : {}),
								...linked,
								...changed(change),
							});
					}
					break;
				}
				case "drawing": {
					if (!pictures) break;
					const inline = firstChild(child, "inline");
					if (!inline) {
						pictures.skip();
						break;
					}
					const picture = await pictures.read(
						inline,
						rels,
						firstChild(inline, "docPr"),
					);
					if (picture) {
						const extent = firstChild(inline, "extent");
						const width = extent && Number(attr(extent, "cx")) / 9525;
						const height = extent && Number(attr(extent, "cy")) / 9525;
						if (
							width &&
							height &&
							width > 0 &&
							height > 0 &&
							Math.max(width, height) <= 100_000
						)
							Object.assign(picture, { width, height });
						parts.push({ type: "picture", picture, ...changed(change) });
					}
					break;
				}
				case "pict":
					pictures?.skip();
					break;
				case "footnoteReference": {
					const text = footnotes.get(attr(child, "id") ?? "");
					if (text !== undefined)
						parts.push({ type: "footnote", text, ...changed(change) });
					break;
				}
				case "pPr":
				case "rPr":
					break;
				default:
					await walk(child, marks, change, hyperlink);
			}
		}
	};
	await walk(paragraph);
	return parts;
}

function wordFootnotes(xml: string | null, styles: XmlElement) {
	const notes = new Map<string, string>();
	if (!xml) return notes;
	const root = firstChild(
		projectWordRevisions(visibleWord(parseXml(xml), styles).visible),
		"footnotes",
	);
	if (!root) return notes;
	for (const note of childElements(root, "footnote")) {
		const id = attr(note, "id");
		const type = attr(note, "type");
		if (!id || (type && type !== "normal")) continue;
		notes.set(
			id,
			[...descendants(note, "p")]
				.map((paragraph) => paragraphText(paragraph))
				.join("\n"),
		);
	}
	return notes;
}

/** Resolve paragraph style properties independently along the based-on chain. */
function wordParagraphStyle(styles: XmlElement) {
	const byId = new Map<string, XmlElement>();
	for (const style of descendants(styles, "style")) {
		const id = attr(style, "styleId");
		if (id && attr(style, "type") === "paragraph") byId.set(id, style);
	}
	const defaults = firstDescendant(styles, "docDefaults");
	return (id: string, paragraph: XmlElement) => {
		const chain = [];
		const direct = firstChild(paragraph, "pPr");
		if (direct) chain.push(direct);
		let style = byId.get(id);
		for (let depth = 0; style && depth < 20; depth++) {
			chain.push(style);
			const base = firstChild(style, "basedOn");
			style = base && byId.get(attr(base, "val") ?? "");
		}
		if (defaults) chain.push(defaults);
		return {
			runs: chain.flatMap((part) => {
				const properties =
					firstChild(part, "rPr") ??
					(part === defaults && firstDescendant(part, "rPr"));
				return properties ? [properties] : [];
			}),
			spacing: chain.flatMap((part) => {
				const spacing = firstDescendant(part, "spacing");
				return spacing ? [spacing] : [];
			}),
		};
	};
}

/** Every language of Word calls this style "caption" inside the file. */
function captionStyles(styles: XmlElement) {
	const ids = new Set<string>();
	for (const style of descendants(styles, "style"))
		if (
			/^caption$/i.test(attr(firstChild(style, "name") ?? style, "val") ?? "")
		)
			ids.add(attr(style, "styleId") ?? "");
	return ids;
}

const isQuoteStyle = (style?: string) =>
	/^(intense\s*)?quote$/i.test(style ?? "");

function quoteStyles(styles: XmlElement) {
	const ids = new Set<string>();
	for (const style of descendants(styles, "style")) {
		const id = attr(style, "styleId");
		if (id && isQuoteStyle(attr(firstChild(style, "name") ?? style, "val")))
			ids.add(id);
	}
	return ids;
}

function headingStyles(styles: XmlElement) {
	const levels = new Map<string, number>();
	for (const style of descendants(styles, "style")) {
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

const ALIGNMENTS: Record<string, "center" | "right" | "justify"> = {
	center: "center",
	right: "right",
	end: "right",
	both: "justify",
};
/** Where a line stands, and whether it is a caption. */
function lineLayout(paragraph: XmlElement, captions: ReadonlySet<string>) {
	const properties = firstChild(paragraph, "pPr");
	const side = properties && firstChild(properties, "jc");
	const align = side && ALIGNMENTS[attr(side, "val") ?? ""];
	const style = properties && firstChild(properties, "pStyle");
	return {
		...(align ? { align } : {}),
		...(style && captions.has(attr(style, "val") ?? "")
			? { caption: true as const }
			: {}),
	};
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

function wordLosses(body: XmlElement): OfficeFileContent["copyLosses"] {
	const ids = (...tags: string[]) =>
		new Set(
			tags
				.flatMap((tag) =>
					Array.from(descendants(body, tag), (node) => attr(node, "id")),
				)
				.filter(Boolean),
		);
	const count = (tag: string) => Array.from(descendants(body, tag)).length;
	let mergedRanges = 0;
	for (const cell of descendants(body, "tcPr")) {
		const vertical = firstChild(cell, "vMerge");
		const horizontal = firstChild(cell, "hMerge");
		const span = firstChild(cell, "gridSpan");
		if (
			vertical
				? attr(vertical, "val") === "restart"
				: horizontal
					? attr(horizontal, "val") === "restart"
					: span && Number(attr(span, "val")) > 1
		)
			mergedRanges++;
	}
	return {
		comments: ids("commentReference", "commentRangeStart").size,
		endnotes: ids("endnoteReference").size,
		headers: 0,
		footers: ids("footerReference").size,
		insertions: count("ins"),
		deletions: count("del"),
		formatting: count("rPrChange") + count("pPrChange"),
		mergedRanges,
	};
}

/** Fields that Word works out again, such as a table total or today's date. */
function updatingFields(body: XmlElement) {
	const codes: string[] = [];
	const open: string[] = [];
	const walk = (element: XmlElement) => {
		for (const child of childElements(element)) {
			const name = localName(child.name);
			if (name === "fldSimple") codes.push(attr(child, "instr") ?? "");
			else if (name === "instrText" && open.length)
				open[open.length - 1] += xmlText(child);
			else if (name === "fldChar") {
				const type = attr(child, "fldCharType");
				if (type === "begin") open.push("");
				else if (type === "end") codes.push(open.pop() ?? "");
			}
			walk(child);
		}
	};
	walk(body);
	return codes.filter((code) =>
		/^\s*(?:=|(?:DATE|TIME|SAVEDATE|PRINTDATE|CREATEDATE|REF)\b)/i.test(code),
	).length;
}

function landscapeSection(section: XmlElement) {
	const size = firstChild(section, "pgSz");
	if (!size) return false;
	const orientation = attr(size, "orient");
	return orientation
		? orientation === "landscape"
		: Number(attr(size, "w")) > Number(attr(size, "h"));
}

export async function readDocx(
	zip: ZipReader,
	limits: Pick<typeof OFFICE_READ_LIMITS, "blocks">,
	forEditableCopy: boolean,
	reviewWordChanges: boolean,
	includeFormatting: boolean,
): Promise<OfficeFileContent> {
	const xml = await zip.text("word/document.xml");
	if (!xml) throw new Error("This file is not a readable Word document.");
	const { root, count: equations } = plainEquations(parseXml(xml));
	const source = firstDescendant(root, "body");
	const relationsXml = await zip.text("word/_rels/document.xml.rels");
	const rels = relationships(relationsXml, "word/");
	const targets = wordLinkTargets(includeFormatting ? relationsXml : null);
	const part = (type: string) =>
		[...rels.values()].find((rel) => rel.type.endsWith(`/${type}`))?.target ??
		`word/${type}.xml`;
	const styles = parseXml((await zip.text(part("styles"))) ?? "");
	const shown = source && visibleWord(source, styles);
	const body =
		shown && reviewWordChanges ? plainMoves(shown.visible) : shown?.visible;
	const headings = headingStyles(styles);
	const captions = captionStyles(styles);
	const quotes = quoteStyles(styles);
	const paragraphStyle = wordParagraphStyle(styles);
	const numbering = parseXml((await zip.text(part("numbering"))) ?? "");
	const themePart =
		[...rels.values()].find((rel) => rel.type.endsWith("/theme"))?.target ??
		"word/theme/theme1.xml";
	const theme = includeFormatting ? await zip.text(themePart) : null;
	const colors = wordColors(
		parseXml(theme ?? ""),
		parseXml(theme ? ((await zip.text(part("settings"))) ?? "") : ""),
	);
	const fonts = wordFonts(styles, parseXml(theme ?? ""));
	const formatting = {
		headings,
		captions,
		quotes,
		paragraphStyle,
		fonts,
		colors,
	};
	const wordComments = forEditableCopy
		? await readWordComments(zip, rels)
		: undefined;
	const revisions =
		body && reviewWordChanges
			? await inspectWordRevisions(body, zip, rels)
			: "none";
	const footer =
		forEditableCopy && body ? await wordFooter(body, zip, rels) : undefined;
	const proposedBody = body && projectWordRevisions(body);
	const sections =
		forEditableCopy && proposedBody ? wordSections(proposedBody) : [];
	const landscapeSections = sections.filter(landscapeSection).length;
	const landscape =
		landscapeSections > 0 &&
		landscapeSections === sections.length &&
		// A section break without a final sectPr leaves a default last section.
		Boolean(proposedBody && firstChild(proposedBody, "sectPr"));
	const header = sections.length
		? await wordHeader(
				sections,
				zip,
				rels,
				styles,
				officePictureReader(zip),
				footer?.recoveredHeader,
			)
		: undefined;
	const logoBytes = header?.look?.logo?.src.length ?? 0;
	const proposedPictures = forEditableCopy
		? officePictureReader(zip, logoBytes)
		: undefined;
	const footnotes = wordFootnotes(
		forEditableCopy ? await zip.text(part("footnotes")) : null,
		styles,
	);
	const { listItems, linkLosses, ...proposed } = await wordBlocks(
		proposedBody,
		formatting,
		wordNumbering(styles, numbering),
		includeFormatting,
		proposedPictures,
		rels,
		limits.blocks,
		wordComments,
		footnotes,
		targets,
	);
	const previousPictures =
		forEditableCopy && revisions === "text" && !proposed.truncated
			? officePictureReader(zip, logoBytes)
			: undefined;
	const previous =
		body && revisions === "text" && !proposed.truncated
			? await wordBlocks(
					projectWordRevisions(body, true),
					formatting,
					wordNumbering(styles, numbering),
					includeFormatting,
					previousPictures,
					rels,
					limits.blocks,
					wordComments,
					footnotes,
					targets,
				)
			: undefined;
	const tracked =
		body && previous && forEditableCopy
			? await wordBlocks(
					body,
					formatting,
					wordNumbering(styles, numbering),
					true,
					officePictureReader(zip, logoBytes),
					rels,
					limits.blocks,
					undefined,
					footnotes,
					targets,
				)
			: undefined;
	const ownFonts = [fonts.text, fonts.heading].some(
		(font) => font && !isOfficeDefaultFont(font),
	);
	const wordAppearance =
		header?.look || landscape || (forEditableCopy && ownFonts)
			? {
					...footer?.appearance,
					look: {
						...header?.look,
						...(landscape ? { orientation: "landscape" as const } : {}),
						...(ownFonts && fonts.text ? { font: fonts.text } : {}),
						...(ownFonts && fonts.heading && fonts.heading !== fonts.text
							? { headingFont: fonts.heading }
							: {}),
					},
				}
			: footer?.appearance;
	const copyLosses =
		forEditableCopy && body
			? {
					...wordLosses(body),
					...footer?.losses,
					...header?.losses,
					...(tracked?.linkLosses ?? linkLosses),
					...(!landscape && landscapeSections
						? { mixedPageOrientation: landscapeSections }
						: {}),
					equations,
					fields: updatingFields(body),
					tableStyles: [...descendants(body, "tbl")].length,
					hidden: shown?.hidden ?? 0,
					textBoxes: shown?.textBoxes ?? 0,
					listItems: Math.max(listItems, previous?.listItems ?? 0),
					pictures: Math.max(
						proposedPictures?.omitted ?? 0,
						previousPictures?.omitted ?? 0,
					),
				}
			: undefined;
	return {
		kind: "document",
		format: "docx",
		...proposed,
		...(wordAppearance ? { wordAppearance } : {}),
		...(copyLosses ? { copyLosses } : {}),
		...(revisions !== "none"
			? {
					wordRevisions:
						previous && !previous.truncated && !tracked?.truncated
							? {
									previousBlocks: previous.blocks,
									...(tracked ? { trackedBlocks: tracked.blocks } : {}),
								}
							: ("requiresWord" as const),
				}
			: {}),
	};
}

/** The first line of a table of contents; one of figures is ordinary text. */
function startsContents(paragraph: XmlElement): boolean {
	let code = "";
	for (const part of descendants(paragraph, "instrText")) code += xmlText(part);
	return /^\s*TOC\b/.test(code) && !/\\c\b/.test(code);
}

async function wordBlocks(
	body: XmlElement | undefined,
	{
		headings,
		captions,
		quotes,
		paragraphStyle,
		fonts,
		colors,
	}: {
		headings: ReturnType<typeof headingStyles>;
		captions: ReadonlySet<string>;
		quotes: ReadonlySet<string>;
		paragraphStyle: ReturnType<typeof wordParagraphStyle>;
		fonts: ReturnType<typeof wordFonts>;
		colors: ReturnType<typeof wordColors>;
	},
	numbering: ReturnType<typeof wordNumbering>,
	includeFormatting: boolean,
	pictures: ReturnType<typeof officePictureReader> | undefined,
	rels: ReturnType<typeof relationships>,
	maxBlocks: number,
	commentsById: Awaited<ReturnType<typeof readWordComments>> | undefined,
	footnotes: ReturnType<typeof wordFootnotes>,
	targets: ReadonlyMap<string, string>,
) {
	let listItems = 0;
	const linkLosses = { bookmarkLinks: 0, unsupportedLinks: 0 };
	const link: WordLink = (target, bookmark) => {
		if ((!target && bookmark) || target?.startsWith("#")) {
			linkLosses.bookmarkLinks++;
			return null;
		}
		const address =
			target && bookmark ? `${target.split("#", 1)[0]}#${bookmark}` : target;
		const href = address && webOrMailLink(address);
		if (href) return href;
		linkLosses.unsupportedLinks++;
		return null;
	};
	const lineOf = (paragraph: XmlElement): WordLine => {
		const properties = firstChild(paragraph, "pPr");
		const style = properties && firstChild(properties, "pStyle");
		const id = (style && attr(style, "val")) ?? undefined;
		const isHeading = !!headingLevel(paragraph, headings);
		const runs = isHeading ? paragraphStyle(id ?? "", paragraph).runs : [];
		return {
			size: runs.map(halfPoints).find((size) => size !== undefined),
			color: runs.map((run) => colors(run).color).find(Boolean),
			font: fonts.line(id),
			copyFont: (isHeading ? fonts.heading : undefined) ?? fonts.text,
			fonts,
		};
	};
	const blocks: OfficeDocumentBlock[] = [];
	let truncated = false;
	// What the end of one paragraph says about the start of the next.
	let before: OfficeWordChange = {};
	// How many fields are open within a table of contents; 0 outside of one.
	let contents = 0;
	const walk = async (element: XmlElement) => {
		for (const child of childElements(element)) {
			if (blocks.length >= maxBlocks) {
				truncated = true;
				break;
			}
			const local = localName(child.name);
			if (local === "p" && (contents || startsContents(child))) {
				if (!contents) blocks.push({ type: "tableOfContents", text: "" });
				for (const mark of descendants(child, "fldChar")) {
					const type = attr(mark, "fldCharType");
					if (type === "begin") contents++;
					else if (type === "end") contents--;
				}
				before = {};
			} else if (local === "p") {
				const raw = paragraphText(child);
				const list = numbering(child);
				const label = list?.label ? `${list.label} ` : "";
				const text = (label + raw.trim()).trimEnd();
				const parts = includeFormatting
					? await wordParts(
							child,
							pictures,
							rels,
							footnotes,
							lineOf(child),
							colors,
							targets,
							link,
							commentsById,
						)
					: undefined;
				const change = before;
				before = {};
				const end = endChange(child);
				for (const [kind] of CHANGES) {
					// A paragraph that is new, or goes, as a whole says so itself.
					if (!change[kind] && parts?.every((part) => part.change?.[kind]))
						change[kind] = end[kind];
					else before[kind] = end[kind];
					if (!change[kind]) delete change[kind];
					if (!before[kind]) delete before[kind];
				}
				const level = headingLevel(child, headings);
				const properties = firstChild(child, "pPr");
				const style = properties && firstChild(properties, "pStyle");
				const styleId = (style && attr(style, "val")) ?? "";
				const spacing =
					level && includeFormatting
						? paragraphStyle(styleId, child).spacing
						: [];
				const space = (edge: "before" | "after") => {
					const value = spacing
						.map((part) => attr(part, edge))
						.find((v) => v !== undefined);
					const twips = Number(value);
					return Number.isInteger(twips) && twips >= 0 && twips <= 7200
						? twips
						: undefined;
				};
				const beforeTwips = space("before");
				const afterTwips = space("after");
				const formatted = properties && firstChild(properties, "pPrChange");
				if (formatted) {
					const was = headingLevel(formatted, headings);
					if (was !== level)
						change.format = { ...wordAuthor(formatted), level: was };
				}
				const rich = parts?.some(isRichPart);
				if (!text && !rich) continue;
				const nativeList =
					!level && !parts?.some((part) => part.type === "pageBreak")
						? list?.native
						: undefined;
				const prefix = nativeList ? "" : label;
				if (prefix) listItems++;
				if (parts && rich && prefix) {
					const firstContent = parts.findIndex(
						(part) => part.type !== "pageBreak",
					);
					parts.splice(firstContent < 0 ? parts.length : firstContent, 0, {
						type: "text",
						text: prefix,
						...changed(change),
					});
				}
				blocks.push({
					...(level
						? {
								type: "heading" as const,
								level: Math.min(4, Math.max(1, level)) as 1 | 2 | 3 | 4,
								text,
								...(beforeTwips === undefined ? {} : { beforeTwips }),
								...(afterTwips === undefined ? {} : { afterTwips }),
								...(level === 1 && /^title$/i.test(styleId)
									? { title: true as const }
									: {}),
							}
						: {
								type: "paragraph" as const,
								text,
								...(nativeList
									? { list: nativeList }
									: quotes.has(styleId) || isQuoteStyle(styleId)
										? { quote: true as const }
										: {}),
							}),
					...(rich ? { parts } : {}),
					...(includeFormatting ? lineLayout(child, captions) : {}),
					...changed(change),
				});
			} else if (local === "tbl") {
				before = {};
				let change: OfficeWordChange = {};
				const rowChanges: { row: number; change: OfficeWordChange }[] = [];
				const cellChanges: NonNullable<
					Extract<OfficeDocumentBlock, { type: "table" }>["cellChanges"]
				> = [];
				const changeOf = (part: XmlElement) => {
					let found: OfficeWordChange | undefined;
					for (const [kind, tag] of CHANGES) {
						const marked = markedChange(part, tag);
						if (marked) found = wordChange(kind, marked, found);
					}
					return found;
				};
				const rows: string[][] = [];
				const columnSpans: number[][] = [];
				const grid = firstChild(child, "tblGrid");
				const columnWidths =
					includeFormatting && grid
						? childElements(grid, "gridCol")
								.slice(0, 64)
								.map((column) => {
									const width = Math.round(Number(attr(column, "w")) / 15);
									return width >= 40 && width <= 2000 ? width : 0;
								})
						: undefined;
				const cellFills: NonNullable<
					Extract<OfficeDocumentBlock, { type: "table" }>["cellFills"]
				> = [];
				const richCells: NonNullable<
					Extract<OfficeDocumentBlock, { type: "table" }>["richCells"]
				> = [];
				for (const row of childElements(child, "tr")) {
					const cells: string[] = [];
					const spans: number[] = [];
					for (const cell of childElements(row, "tc")) {
						const comes = changeOf(cell);
						if (comes)
							cellChanges.push({
								row: rows.length,
								column: cells.length,
								change: comes,
							});
						const properties = firstChild(cell, "tcPr");
						const shading =
							includeFormatting && properties && firstChild(properties, "shd");
						if (shading && attr(shading, "val") === "clear") {
							const fill = colors(properties!).highlight;
							if (fill)
								cellFills.push({
									row: rows.length,
									column: cells.length,
									color: `#${fill}`,
								});
						}
						const gridSpan = properties && firstChild(properties, "gridSpan");
						const span = gridSpan ? Number(attr(gridSpan, "val")) : 1;
						spans.push(Number.isSafeInteger(span) && span > 1 ? span : 1);
						const paragraphs = [...descendants(cell, "p")];
						const labels = paragraphs.map((paragraph) => {
							const label = numbering(paragraph)?.label;
							if (label) listItems++;
							return label;
						});
						if (
							includeFormatting &&
							((commentsById?.size &&
								!!firstDescendant(cell, "commentRangeStart")) ||
								(commentsById?.size &&
									!!firstDescendant(cell, "commentRangeEnd")) ||
								[
									"rPr",
									"ins",
									"del",
									"sdt",
									"hyperlink",
									"fldSimple",
									"fldChar",
								].some((tag) => firstDescendant(cell, tag)) ||
								(pictures &&
									(firstDescendant(cell, "drawing") ||
										firstDescendant(cell, "pict"))) ||
								(footnotes.size && firstDescendant(cell, "footnoteReference")))
						) {
							const parts: OfficeWordPart[] = [];
							let end: OfficeWordChange = {};
							for (const [index, paragraph] of paragraphs.entries()) {
								const inline = (
									await wordParts(
										paragraph,
										pictures,
										rels,
										footnotes,
										lineOf(paragraph),
										colors,
										targets,
										link,
										commentsById,
									)
								).filter((part) => part.type !== "pageBreak");
								const label = labels[index];
								if (!inline.length && !label) continue;
								if (parts.length)
									parts.push({ type: "text", text: "\n", ...changed(end) });
								end = endChange(paragraph);
								if (label)
									parts.push({
										type: "text",
										text: inline.length ? `${label} ` : label,
									});
								for (const part of inline) parts.push(part);
							}
							if (parts.some(isRichPart))
								richCells.push({
									row: rows.length,
									column: cells.length,
									parts,
								});
						}
						cells.push(
							paragraphs
								.map((paragraph, index) => {
									const label = labels[index];
									const text = paragraphText(paragraph).trim();
									return label ? `${label} ${text}`.trimEnd() : text;
								})
								.filter(Boolean)
								.join("\n"),
						);
					}
					const rowChange = changeOf(row);
					if (rowChange)
						rowChanges.push({ row: rows.length, change: rowChange });
					rows.push(cells);
					columnSpans.push(spans);
				}
				const [first] = rowChanges;
				if (
					first &&
					rowChanges.length === rows.length &&
					rowChanges.every((one) => sameChange(one.change, first.change))
				) {
					change = first.change;
					rowChanges.length = 0;
				}
				if (richCells.length || rows.some((row) => row.some(Boolean)))
					blocks.push({
						type: "table",
						rows,
						...(columnWidths?.some(Boolean) ? { columnWidths } : {}),
						...(cellFills.length ? { cellFills } : {}),
						...changed(change),
						...(rowChanges.length ? { rowChanges } : {}),
						...(cellChanges.length ? { cellChanges } : {}),
						...(richCells.length ? { richCells } : {}),
						...(columnSpans.some((row) => row.some((span) => span > 1))
							? { columnSpans }
							: {}),
					});
			} else if (local !== "sectPr") await walk(child);
		}
	};
	if (body) await walk(body);
	return { truncated, blocks, listItems, linkLosses };
}

// ---------------------------------------------------------------------------
// PPTX

function shapeParagraphs(shape: XmlElement) {
	return [...descendants(shape, "p")]
		.map((paragraph) => paragraphText(paragraph).trim())
		.filter(Boolean);
}

function placeholderType(shape: XmlElement) {
	const placeholder = slidePlaceholder(shape);
	return placeholder ? (attr(placeholder, "type") ?? "body") : null;
}

function slideBackground(tree: XmlElement): string | undefined {
	const slide = firstChild(tree, "sld") ?? firstChild(tree, "sldMaster");
	const common = slide && firstChild(slide, "cSld");
	const background = common && firstChild(common, "bg");
	const properties = background && firstChild(background, "bgPr");
	const fill = properties && firstChild(properties, "solidFill");
	const rgb = fill && firstChild(fill, "srgbClr");
	if (!rgb || childElements(rgb).length > 0) return undefined;
	const value = attr(rgb, "val");
	return value && /^[\da-f]{6}$/i.test(value)
		? `#${value.toLowerCase()}`
		: undefined;
}

async function readSlideBrand(
	zip: ZipReader,
	presentation: XmlElement,
	rels: ReturnType<typeof relationships>,
	pictures: ReturnType<typeof officePictureReader>,
): Promise<Extract<OfficeFileContent, { kind: "slides" }>["slideBrand"]> {
	const masterId = firstDescendant(presentation, "sldMasterId");
	const masterPath =
		masterId && rels.get(relationshipId(masterId) ?? "")?.target;
	if (!masterPath) return undefined;
	const master = visibleSlide(
		parseXml((await zip.text(masterPath)) ?? ""),
	).visible;
	const masterRels = relationships(
		await zip.text(relsPath(masterPath)),
		folder(masterPath),
	);
	const themePath = [...masterRels.values()].find((rel) =>
		rel.type.endsWith("/theme"),
	)?.target;
	const themeTree = parseXml((themePath && (await zip.text(themePath))) || "");
	const scheme = firstDescendant(themeTree, "clrScheme");
	const color = (key: string) => {
		const slot = scheme && firstChild(scheme, key);
		const rgb = slot && childElements(slot)[0];
		const value = rgb && (attr(rgb, "lastClr") ?? attr(rgb, "val"));
		return value && /^[\da-f]{6}$/i.test(value)
			? `#${value.toLowerCase()}`
			: undefined;
	};
	const font = (key: string) => {
		const group = firstDescendant(themeTree, key);
		const latin = group && firstChild(group, "latin");
		return (latin && attr(latin, "typeface")?.slice(0, 120)) || undefined;
	};
	const mapping = firstDescendant(master, "clrMap");
	const theme = {
		headingFont: font("majorFont"),
		bodyFont: font("minorFont"),
		background:
			slideBackground(master) ??
			color((mapping && attr(mapping, "bg1")) || "lt1"),
		foreground: color((mapping && attr(mapping, "tx1")) || "dk1"),
		accent: color((mapping && attr(mapping, "accent1")) || "accent1"),
	};
	const size = firstDescendant(presentation, "sldSz");
	const width = Number(size && attr(size, "cx"));
	const height = Number(size && attr(size, "cy"));
	for (const shape of descendants(master, "pic")) {
		const description = firstDescendant(shape, "cNvPr");
		const explicit = description && attr(description, "name") === "deck-logo";
		const transform = firstDescendant(shape, "xfrm");
		const offset = transform && firstChild(transform, "off");
		const extent = transform && firstChild(transform, "ext");
		const x = Number(offset && attr(offset, "x"));
		const y = Number(offset && attr(offset, "y"));
		const w = Number(extent && attr(extent, "cx"));
		const h = Number(extent && attr(extent, "cy"));
		if (
			!explicit &&
			(!(w > 0 && h > 0 && w <= width * 0.35 && h <= height * 0.25) ||
				Math.min(x, width - x - w) > width * 0.15 ||
				Math.min(y, height - y - h) > height * 0.15)
		)
			continue;
		const image = await pictures.read(shape, masterRels, description);
		if (image) {
			const vertical = y + h / 2 > height / 2 ? "bottom" : "top";
			const horizontal = x + w / 2 > width / 2 ? "right" : "left";
			return {
				theme,
				logo: {
					src: image.src,
					alt: image.alt?.slice(0, 300),
					position: `${vertical}-${horizontal}`,
					showOnCover: true,
				},
			};
		}
	}
	return { theme };
}

function slideTableCellStyle(cell: XmlElement): OsSlideTableCellStyle | null {
	const rgb = (properties: XmlElement | undefined) => {
		const solid = properties && firstChild(properties, "solidFill");
		const color = solid && firstChild(solid, "srgbClr");
		const value = color && attr(color, "val");
		return value && /^[0-9a-f]{6}$/i.test(value) ? `#${value}` : undefined;
	};
	const properties = firstChild(cell, "tcPr");
	const paragraph = firstDescendant(cell, "p");
	const run = paragraph && firstChild(paragraph, "r");
	const runStyle = run && firstChild(run, "rPr");
	const paragraphStyle = paragraph && firstChild(paragraph, "pPr");
	const defaults = paragraphStyle && firstChild(paragraphStyle, "defRPr");
	const style: OsSlideTableCellStyle = {};
	const color = rgb(runStyle) ?? rgb(defaults);
	const background = rgb(properties);
	if (color) style.color = color;
	if (background) style.background = background;
	const font = [runStyle, defaults]
		.map((part) => {
			const latin = part && firstChild(part, "latin");
			return latin && attr(latin, "typeface");
		})
		.find(Boolean);
	if (font && /^[\p{L}\p{N} ._-]{1,120}$/u.test(font)) style.fontFamily = font;
	const size =
		Number(
			(runStyle && attr(runStyle, "sz")) ?? (defaults && attr(defaults, "sz")),
		) / 80;
	if (size >= 1 && size <= 400) style.fontSize = size;
	for (const [edge, tag] of [
		["borderTop", "lnT"],
		["borderRight", "lnR"],
		["borderBottom", "lnB"],
		["borderLeft", "lnL"],
	] as const) {
		const line = rgb(properties && firstChild(properties, tag));
		if (line) style[edge] = line;
	}
	return Object.keys(style).length ? style : null;
}

function readSlideTables(
	frames: XmlElement[],
	text: string[],
	maxTables: number,
	tableTextRoom: number,
) {
	const tables: string[][][] = [];
	const placed = new Map<
		XmlElement,
		Pick<
			NonNullable<OsPresentationElement["props"]>,
			"rows" | "tableCellStyles"
		>
	>();
	const plain = new Map<XmlElement, string[]>();
	let flattened = 0;
	let mergedRanges = 0;
	for (const frame of frames) {
		for (const table of descendants(frame, "tbl")) {
			const cells = childElements(table, "tr").map((row) =>
				childElements(row, "tc"),
			);
			const rows = cells.map((row) =>
				row.map((cell) =>
					[...descendants(cell, "p")].map((paragraph) =>
						paragraphText(paragraph),
					),
				),
			);
			if (
				tables.length < maxTables &&
				rows.length > 0 &&
				rows.length <= OS_SLIDE_TABLE_MAX_ROWS
			) {
				const grid = rows.map((row) =>
					row.map((paragraphs) => paragraphs.join("\n")),
				);
				const columns = grid[0]!.length;
				const chars = grid.flat().reduce((sum, cell) => sum + cell.length, 0);
				if (
					columns > 0 &&
					columns <= OS_SLIDE_TABLE_MAX_COLUMNS &&
					chars <= tableTextRoom &&
					grid.every(
						(row) =>
							row.length === columns &&
							row.every((cell) => cell.length <= OS_SLIDE_TABLE_MAX_CELL_CHARS),
					)
				) {
					tables.push(grid);
					const tableCellStyles = cells.map((row) =>
						row.map(slideTableCellStyle),
					);
					placed.set(frame, {
						rows: grid,
						...(tableCellStyles.some((row) => row.some(Boolean))
							? { tableCellStyles }
							: {}),
					});
					tableTextRoom -= chars;
					for (const cell of cells.flat()) {
						const continuation = ["hMerge", "vMerge"].some((name) =>
							/^(1|true)$/.test(attr(cell, name) ?? ""),
						);
						if (
							!continuation &&
							(Number(attr(cell, "gridSpan")) > 1 ||
								Number(attr(cell, "rowSpan")) > 1)
						)
							mergedRanges++;
					}
					continue;
				}
			}
			flattened++;
			const lines = rows.map((row) =>
				row
					.map((cell) =>
						cell
							.map((line) => line.trim())
							.filter(Boolean)
							.join(" "),
					)
					.join(" | "),
			);
			plain.set(frame, lines);
			text.push(...lines);
		}
	}
	return { tables, flattened, mergedRanges, placed, plain };
}

export async function readPptx(
	zip: ZipReader,
	limits: Pick<typeof OFFICE_READ_LIMITS, "slides">,
	forEditableCopy: boolean,
): Promise<OfficeFileContent> {
	const presentationXml = await zip.text("ppt/presentation.xml");
	if (!presentationXml)
		throw new Error("This file is not a readable presentation.");
	const rels = relationships(
		await zip.text("ppt/_rels/presentation.xml.rels"),
		"ppt/",
	);
	const slides: OfficeSlide[] = [];
	const losses = {
		hidden: 0,
		charts: 0,
		tables: 0,
		mergedRanges: 0,
		backgrounds: 0,
		animations: 0,
		slideLayouts: 0,
		slideContent: 0,
		comments: 0,
		links: 0,
		smartArtDrawings: 0,
		videos: 0,
		sounds: 0,
		equations: 0,
	};
	const chartWarnings = new Set<string>();
	const pictures = forEditableCopy ? officePictureReader(zip) : undefined;
	if (forEditableCopy) {
		for (const path of zip.names()) {
			if (!/^ppt\/comments\/[^/]+\.xml$/i.test(path)) continue;
			const tree = parseXml((await zip.text(path)) ?? "");
			for (const tag of ["cm", "comment", "reply"])
				losses.comments += [...descendants(tree, tag)].length;
		}
	}
	let truncated = false;
	const presentation = parseXml(presentationXml);
	const scale = presentationCanvasScale(presentation);
	const readLayout = slideLayoutReader(zip, scale);
	const brand = pictures
		? await readSlideBrand(zip, presentation, rels, pictures)
		: undefined;
	let firstShowsMaster = true;
	for (const id of descendants(presentation, "sldId")) {
		if (slides.length >= limits.slides) {
			truncated = true;
			break;
		}
		const part = rels.get(relationshipId(id) ?? "")?.target;
		const xml = part ? await zip.text(part) : null;
		if (!part || xml === null) continue;
		let title = "";
		let titleLink: string | undefined;
		let titleText: string | undefined;
		const text: string[] = [];
		const linkedText: NonNullable<OfficeSlide["linkedText"]> = [];
		const { root, count: equations } = plainEquations(parseXml(xml));
		losses.equations += equations;
		const { visible: tree, hidden } = visibleSlide(root);
		losses.hidden += hidden;
		const slideRelsXml = await zip.text(relsPath(part));
		const slideRels = relationships(slideRelsXml, folder(part));
		const targets = new Map<string, string>();
		if (forEditableCopy && slideRelsXml)
			for (const rel of descendants(parseXml(slideRelsXml), "Relationship")) {
				const id = attr(rel, "Id");
				if (
					id &&
					attr(rel, "TargetMode") === "External" &&
					attr(rel, "Type")?.endsWith("/hyperlink")
				) {
					const target = externalLink(attr(rel, "Target"));
					if (target) targets.set(id, target);
				}
			}
		const retainedClicks = new Set<XmlElement>();
		const readLink = (
			properties: XmlElement | undefined,
			kept: Set<XmlElement>,
		) => {
			const click = properties && firstChild(properties, "hlinkClick");
			const id = click && relationshipId(click);
			const target = id ? targets.get(id) : undefined;
			if (click && target) kept.add(click);
			return target;
		};
		const shapeLink = (shape: XmlElement) =>
			readLink(firstDescendant(shape, "cNvPr"), retainedClicks);
		const runLink = (run: XmlElement, kept: Set<XmlElement>) =>
			readLink(firstChild(run, "rPr"), kept);
		const linkedLines = (shape: XmlElement, kept: Set<XmlElement>) =>
			[...descendants(shape, "p")]
				.map((paragraph) =>
					childElements(paragraph)
						.filter((run) => ["r", "fld", "br"].includes(localName(run.name)))
						.map((run) => {
							const value = paragraphText(run);
							const href = /[^\r\n]/.test(value)
								? runLink(run, kept)
								: undefined;
							return href ? writeSlideLink(value, href) : value;
						})
						.join("")
						.trim(),
				)
				.filter(Boolean);
		const slideNode = firstChild(tree, "sld");
		const shapes = [
			...slideShapes(slideTree(slideNode), forEditableCopy ? scale : undefined),
		];
		const byKind = (kind: string) =>
			shapes
				.map(({ shape }) => shape)
				.filter((shape) => localName(shape.name) === kind);
		const frames = byKind("graphicFrame");
		const layout =
			forEditableCopy && slideNode
				? await readLayout(slideNode, slideRels)
				: undefined;
		if (!slides.length && slideNode)
			firstShowsMaster = !/^(0|false)$/.test(
				attr(slideNode, "showMasterSp") ?? "",
			);
		const background = layout?.background ?? slideBackground(tree);
		if (forEditableCopy) {
			losses.charts += frames.filter((frame) =>
				firstDescendant(frame, "chart"),
			).length;
			if (layout?.unsupportedBackground) losses.backgrounds++;
			if (["timing", "transition"].some((tag) => firstDescendant(tree, tag)))
				losses.animations++;
			for (const tag of ["videoFile", "quickTimeFile"])
				losses.videos += [...descendants(tree, tag)].length;
			for (const tag of ["audioFile", "wavAudioFile", "snd"])
				losses.sounds += [...descendants(tree, tag)].length;
		}
		const extracts = new Map<XmlElement, string[]>();
		for (const shape of byKind("sp")) {
			const type = placeholderType(shape);
			if (type === "sldNum" || type === "dt" || type === "ftr") continue;
			const lines = shapeParagraphs(shape);
			if (lines.length) extracts.set(shape, lines);
			if (!title && lines.length && (type === "title" || type === "ctrTitle")) {
				title = lines.join(" ");
				titleLink = shapeLink(shape);
				if (targets.size) {
					const kept = new Set<XmlElement>();
					const markup = linkedLines(shape, kept).join(" ");
					if (kept.size && markup.length <= 300) {
						titleText = markup;
						for (const click of kept) retainedClicks.add(click);
					}
				}
			} else {
				if (linkedText.length < 30 && targets.size) {
					const link = shapeLink(shape);
					const kept = new Set<XmlElement>();
					const markup = linkedLines(shape, kept).join("\n");
					const keepRuns = kept.size > 0 && markup.length <= 2_000;
					if (link || keepRuns) {
						if (keepRuns) for (const click of kept) retainedClicks.add(click);
						linkedText.push({
							text: keepRuns ? markup : lines.join("\n"),
							...(link ? { link } : {}),
						});
						continue;
					}
				}
				text.push(...lines);
			}
		}
		const charts: NonNullable<OfficeSlide["charts"]> = [];
		const frameCharts = new Map<XmlElement, (typeof charts)[number]>();
		const smartArt = new Map<XmlElement, string[]>();
		for (const frame of frames) {
			const ids = firstDescendant(frame, "relIds");
			if (!ids) continue;
			const data = slideRels.get(attr(ids, "dm") ?? "");
			if (!data?.type.endsWith("/diagramData")) continue;
			losses.smartArtDrawings++;
			const diagramXml = await zip.text(data.target);
			if (!diagramXml) continue;
			const lines: string[] = [];
			for (const point of descendants(parseXml(diagramXml), "pt")) {
				if (attr(point, "type") === "pres") continue;
				const body = firstChild(point, "t");
				if (body) lines.push(...shapeParagraphs(body));
			}
			if (lines.length) smartArt.set(frame, lines);
		}
		text.unshift(...[...smartArt.values()].flat());
		for (const frame of frames) {
			const ref = firstDescendant(frame, "chart");
			if (!ref) continue;
			const warn = (message: string) => {
				if (chartWarnings.size < 20)
					chartWarnings.add(`Slide ${slides.length + 1}: ${message}`);
			};
			if (charts.length + linkedText.length >= OS_SLIDE_MAX_ELEMENTS - 2) {
				warn("This slide has more charts than the copy can hold.");
				break;
			}
			const rel = slideRels.get(relationshipId(ref) ?? "");
			if (rel?.type.endsWith("/chartEx")) {
				warn("A chart was left out: extended Office charts aren’t supported.");
				continue;
			}
			const chartXml = rel?.type.endsWith("/chart")
				? await zip.text(rel.target)
				: null;
			if (!chartXml) {
				warn(
					"A chart was left out: its chart data is missing or linked outside the file.",
				);
				continue;
			}
			const chart = officeChart(chartXml);
			if (chart.warning) {
				warn(chart.warning);
				continue;
			}
			const data = slideChartData(chart);
			if (data) {
				charts.push(data);
				frameCharts.set(frame, data);
			} else
				warn(
					`${chart.label} was left out: its stored chart data is missing or can’t be represented.`,
				);
		}
		if (forEditableCopy) losses.charts -= charts.length;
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
		const slidePictures: NonNullable<OfficeSlide["pictures"]> = [];
		const placedPictures = new Map<
			XmlElement,
			(typeof slidePictures)[number]
		>();
		if (pictures) {
			for (const shape of byKind("pic")) {
				if (
					slidePictures.length + charts.length + linkedText.length >=
					OS_SLIDE_MAX_ELEMENTS - 2
				) {
					pictures.skip();
					continue;
				}
				const picture = await pictures.read(
					shape,
					slideRels,
					firstDescendant(shape, "cNvPr"),
				);
				if (picture) {
					const link = shapeLink(shape);
					const linkedPicture = link ? { ...picture, link } : picture;
					slidePictures.push(linkedPicture);
					placedPictures.set(shape, linkedPicture);
				}
			}
		}
		const pictureTextLength = slidePictures.reduce(
			(sum, picture) => sum + (picture.alt?.length ?? 0),
			0,
		);
		const { tables, flattened, mergedRanges, placed, plain } = readSlideTables(
			frames,
			text,
			// Reserve elements for the title and bullets.
			forEditableCopy
				? OS_SLIDE_MAX_ELEMENTS -
						2 -
						slidePictures.length -
						charts.length -
						linkedText.length
				: 0,
			// Reserve text for the copied title, bullets and notes.
			OS_SLIDE_MAX_TEXT_CHARS - 65_000 - pictureTextLength,
		);
		losses.tables += flattened;
		losses.mergedRanges += mergedRanges;
		let elements: OsPresentationElement[] | undefined;
		let copyNotes = notes;
		if (layout) {
			const fallbackClicks = new Set(retainedClicks);
			retainedClicks.clear();
			const positioned: OsPresentationElement[] = [];
			const behind: OsPresentationElement[] = [];
			const placedShapes = new Map<string, OsPresentationElement>();
			const connectors = new Map<OsPresentationElement, XmlElement>();
			const unplaced: string[] = [];
			let omitted = false;
			let hasPosition = false;
			const keptNotes = notes.slice(0, OS_SLIDE_MAX_TEXT_CHARS);
			let room = OS_SLIDE_MAX_TEXT_CHARS - keptNotes.length;
			let fallbackDiagram = 0;
			for (const [index, located] of shapes.entries()) {
				const { shape } = located;
				const role = placeholderType(shape);
				if (role === "sldNum" || role === "dt" || role === "ftr") continue;
				const id = `shape-${index + 1}`;
				const keptRuns = new Set<XmlElement>();
				const candidates = layout.elements(located, id, (run) =>
					runLink(run, keptRuns),
				);
				const picture = placedPictures.get(shape);
				const chart = frameCharts.get(shape);
				const table = placed.get(shape);
				const diagram = smartArt.get(shape);
				const lines =
					extracts.get(shape) ??
					plain.get(shape) ??
					table?.rows?.map((row) => row.join(" | "));
				const element =
					candidates?.[0] ??
					(diagram
						? {
								id,
								type: "text" as const,
								x: 72,
								y: 180 + 36 * Math.min(10, fallbackDiagram++),
								width: 1056,
								height: 120,
								style: { fontSize: 20 },
							}
						: undefined);
				if (!element) {
					if (lines) unplaced.push(...lines);
					if (picture || chart || lines) omitted = true;
					continue;
				}
				let incoming = candidates ?? [element];
				let backdrop = false;
				if (picture) {
					incoming = [
						{
							...element,
							type: "image",
							src: picture.src,
							text: picture.alt,
							style: { ...element.style, fit: "cover" },
						},
					];
					backdrop =
						element.x <= 1 &&
						element.y <= 1 &&
						element.x + element.width >= 1199 &&
						element.y + element.height >= 674;
				} else if (chart)
					incoming = [{ ...element, type: "chart", props: { chart } }];
				else if (table)
					incoming = [{ ...element, type: "table", props: table }];
				else if (diagram) incoming = [{ ...element, text: diagram.join("\n") }];
				else if (plain.has(shape))
					incoming = [{ ...element, text: lines?.join("\n") }];
				else if (
					localName(shape.name) === "pic" ||
					localName(shape.name) === "graphicFrame"
				)
					continue;
				hasPosition = true;
				let length = presentationSlideTextLength({ elements: incoming });
				if (length > room && keptRuns.size && incoming === candidates) {
					const plainElements = layout.elements(located, id);
					if (plainElements) {
						incoming = plainElements;
						length = presentationSlideTextLength({ elements: incoming });
						keptRuns.clear();
					}
				}
				if (
					length > room ||
					positioned.length + behind.length + incoming.length >
						OS_SLIDE_MAX_ELEMENTS
				) {
					if (lines) unplaced.push(...lines);
					omitted = true;
					continue;
				}
				room -= length;
				for (const click of keptRuns) retainedClicks.add(click);
				if (incoming.some(({ type }) => supportsSlideLink(type))) {
					const link = shapeLink(shape);
					if (link)
						for (const part of incoming)
							if (supportsSlideLink(part.type)) part.link = link;
				}
				(backdrop ? behind : positioned).push(...incoming);
				const sourceId = slideShapeId(shape);
				const placedElement = incoming[0];
				if (placedElement?.type === "arrow")
					connectors.set(placedElement, shape);
				if (sourceId && placedElement?.type === "shape")
					placedShapes.set(sourceId, placedElement);
			}
			if (hasPosition || !omitted) {
				attachSlideConnectors(connectors, placedShapes);
				elements = [...behind, ...positioned];
				const extra = unplaced.join("\n");
				copyNotes = [keptNotes, extra]
					.filter(Boolean)
					.join("\n\n")
					.slice(0, room + keptNotes.length);
				if (omitted || notes.length > OS_SLIDE_MAX_TEXT_CHARS)
					losses.slideContent++;
			} else {
				for (const click of fallbackClicks) retainedClicks.add(click);
				losses.slideLayouts++;
				const extra = [
					title.length > 300 ? title.slice(300) : "",
					...text.map((line, index) =>
						index < 30 - linkedText.length ? line.slice(2_000) : line,
					),
				].filter(Boolean);
				const fallbackText = [notes, ...extra].filter(Boolean).join("\n");
				const tableChars = tables
					.flat(2)
					.reduce((sum, cell) => sum + cell.length, 0);
				copyNotes = fallbackText.slice(
					0,
					OS_SLIDE_MAX_TEXT_CHARS - 60_300 - pictureTextLength - tableChars,
				);
				if (extra.length || copyNotes.length < fallbackText.length)
					losses.slideContent++;
			}
		}
		if (forEditableCopy)
			for (const click of descendants(tree, "hlinkClick"))
				if (
					!retainedClicks.has(click) &&
					// Playing a video or sound is not a link.
					attr(click, "action") !== "ppaction://media"
				)
					losses.links++;
		slides.push({
			title,
			text,
			...(titleLink ? { titleLink } : {}),
			...(titleText ? { titleText } : {}),
			...(linkedText.length ? { linkedText } : {}),
			...(slideNode && /^(0|false)$/.test(attr(slideNode, "show") ?? "")
				? { skipped: true }
				: {}),
			...(background ? { background } : {}),
			...(tables.length ? { tables } : {}),
			...(copyNotes ? { notes: copyNotes } : {}),
			...(slidePictures.length ? { pictures: slidePictures } : {}),
			...(charts.length ? { charts } : {}),
			...(elements ? { elements } : {}),
		});
	}
	return {
		kind: "slides",
		format: "pptx",
		truncated,
		slides,
		...(brand
			? {
					slideBrand: {
						...brand,
						logo: brand.logo && {
							...brand.logo,
							showOnCover: firstShowsMaster,
						},
					},
				}
			: {}),
		chartWarnings: [...chartWarnings],
		...(pictures
			? { copyLosses: { ...losses, pictures: pictures.omitted } }
			: {}),
	};
}
