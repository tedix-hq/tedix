import {
	childElements,
	firstChild,
	firstDescendant,
	localName,
	scanXml,
	type XmlElement,
	type relationships,
} from "./office-xml";
import type { ZipReader } from "./office-zip";

/** What an insertion or deletion may hold for the reader to keep it. */
const runContainers = new Set([
	"r",
	"sdt",
	"sdtContent",
	"ins",
	"del",
	"hyperlink",
	"fldSimple",
]);
const runParts = new Set([
	"rPr",
	"sdtPr",
	"sdtEndPr",
	"t",
	"delText",
	"tab",
	"br",
	"cr",
	"footnoteReference",
	"drawing",
	"commentReference",
	"commentRangeStart",
	"commentRangeEnd",
	"bookmarkStart",
	"bookmarkEnd",
	"proofErr",
	"lastRenderedPageBreak",
]);
const otherStories = new Set([
	"header",
	"footer",
	"footnotes",
	"endnotes",
	"comments",
	"glossaryDocument",
]);

/**
 * Other formatting than before. What a document keeps of it can be suggested;
 * the rest, such as spacing, is not in a copy at all.
 */
const FORMATTING = /^(numbering|tblGrid|\w+Pr(?:Ex)?)Change$/;

function isRevision(name: string) {
	return (
		/^(ins|del|moveFrom|moveTo|cellIns|cellDel|cellMerge|conflictIns|conflictDel)$/.test(
			name,
		) ||
		/^(move(?:From|To)|customXml(?:Ins|Del|MoveFrom|MoveTo|ConflictIns|ConflictDel))Range(?:Start|End)$/.test(
			name,
		)
	);
}

const onlyRuns = (element: XmlElement): boolean =>
	childElements(element).every(
		(child) =>
			runParts.has(localName(child.name)) ||
			(runContainers.has(localName(child.name)) && onlyRuns(child)),
	);

/**
 * Moved text as what it is without the link between its two places: deleted in
 * one, inserted in the other.
 */
export function plainMoves(element: XmlElement): XmlElement {
	let changed = false;
	const children = element.children.flatMap<XmlElement | string>((child) => {
		if (typeof child === "string") return [child];
		const name = localName(child.name);
		if (/^move(?:From|To)Range(?:Start|End)$/.test(name)) {
			changed = true;
			return [];
		}
		const plain = plainMoves(child);
		const as =
			name === "moveFrom" ? "del" : name === "moveTo" ? "ins" : undefined;
		if (as || plain !== child) changed = true;
		return [as ? { ...plain, name: as } : plain];
	});
	return changed ? { ...element, children } : element;
}

/**
 * Whether every tracked change is an insertion or deletion of text, lines or
 * table rows and columns, or formatting, which a document can keep as suggestions.
 */
export async function inspectWordRevisions(
	body: XmlElement,
	zip: ZipReader,
	rels: ReturnType<typeof relationships>,
) {
	let hasTextRevisions = false;
	const hasUnsupportedRevision = (
		element: XmlElement,
		around = "",
		inTextBox = false,
	): boolean => {
		const parent = localName(element.name);
		const insideTextBox = inTextBox || parent === "txbxContent";
		for (const child of childElements(element)) {
			const name = localName(child.name);
			if (FORMATTING.test(name)) {
				hasTextRevisions = true;
				continue;
			}
			if (isRevision(name)) {
				if (
					insideTextBox ||
					!/^(ins|del|cellIns|cellDel)$/.test(name) ||
					!(
						parent === "trPr" ||
						parent === "tcPr" ||
						(parent === "rPr" && around === "pPr") ||
						(/^(p|hyperlink|fldSimple|ins|del)$/.test(parent) &&
							onlyRuns(child))
					)
				)
					return true;
				hasTextRevisions = true;
			}
			if (hasUnsupportedRevision(child, parent, insideTextBox)) return true;
		}
		return false;
	};
	if (hasUnsupportedRevision(body)) return "requiresWord";
	const storyTargets = new Set<string>();
	let hasFootnotesRelationship = false;
	for (const { target, type } of rels.values()) {
		const story = type.slice(type.lastIndexOf("/") + 1);
		if (otherStories.has(story)) storyTargets.add(target);
		if (story === "footnotes") hasFootnotesRelationship = true;
	}
	// The editable reader also supports the conventional part without a relationship.
	if (!hasFootnotesRelationship) storyTargets.add("word/footnotes.xml");
	for (const target of storyTargets) {
		const xml = await zip.text(target);
		if (!xml) continue;
		let tracked = false;
		scanXml(xml, {
			open(name) {
				if (isRevision(localName(name))) tracked = true;
			},
			close() {},
			text() {},
		});
		if (tracked) return "requiresWord";
	}
	return hasTextRevisions ? "text" : "none";
}

/** Properties as they are, or as they were before their formatting changed. */
function properties(element: XmlElement, previous: boolean): XmlElement {
	const name = localName(element.name);
	const change = firstChild(element, `${name}Change`);
	if (!change) return element;
	const was = previous && firstChild(change, name);
	const rest = childElements(element).filter(
		(child) =>
			child !== change &&
			// The mark that ends a paragraph is not part of its formatting.
			(!previous || (name === "pPr" && localName(child.name) === "rPr")),
	);
	return {
		...element,
		children: [...(was ? childElements(was) : []), ...rest],
	};
}

/** The tracked change of the mark that ends a paragraph, or of a table row or cell. */
export function markedChange(
	element: XmlElement,
	kind: "ins" | "del",
): XmlElement | undefined {
	if (localName(element.name) === "tc")
		return hasMarker(element, "tcPr", kind === "ins" ? "cellIns" : "cellDel");
	const properties = firstChild(
		element,
		localName(element.name) === "tr" ? "trPr" : "pPr",
	);
	const holder =
		localName(element.name) === "tr"
			? properties
			: properties && firstChild(properties, "rPr");
	return holder && firstChild(holder, kind);
}

/**
 * Project a parsed body without editing the upload. The default view also
 * removes deleted/moved-away content before generic text and table traversal.
 */
export function projectWordRevisions(
	source: XmlElement,
	previous = false,
): XmlElement {
	const element = /^[rp]Pr$/.test(localName(source.name))
		? properties(source, previous)
		: source;
	let changed = element !== source;
	const gone = previous
		? /^(ins|moveTo|conflictIns)$/
		: /^(del|moveFrom|conflictDel)$/;
	const kept = previous
		? /^(del|moveFrom|conflictDel)$/
		: /^(ins|moveTo|conflictIns)$/;
	const within = localName(element.name);
	const children: (XmlElement | string)[] = [];
	// A paragraph whose end mark is gone: the next one continues it.
	let open: XmlElement | undefined;
	const close = () => {
		if (open) children.push(open);
		open = undefined;
	};
	for (const child of element.children) {
		if (typeof child === "string") {
			children.push(child);
			continue;
		}
		const name = localName(child.name);
		if (
			gone.test(name) ||
			(name === "tr" && hasMarker(child, "trPr", previous ? "ins" : "del")) ||
			(name === "tc" &&
				hasMarker(child, "tcPr", previous ? "cellIns" : "cellDel")) ||
			(kept.test(name) && (within === "rPr" || within === "trPr")) ||
			/^cell(Ins|Del)$/.test(name)
		) {
			changed = true;
			continue;
		}
		const projected = projectWordRevisions(child, previous);
		if (kept.test(name)) {
			changed = true;
			children.push(...projected.children);
			continue;
		}
		if (previous && name === "delText") {
			changed = true;
			children.push({ ...projected, name: "t" });
			continue;
		}
		if (projected !== child) changed = true;
		if (name !== "p") {
			close();
			children.push(projected);
			continue;
		}
		const paragraph: XmlElement = open
			? {
					...open,
					children: [
						...open.children,
						...projected.children.filter(
							(part) =>
								typeof part === "string" || localName(part.name) !== "pPr",
						),
					],
				}
			: projected;
		open = undefined;
		if (!markedChange(child, previous ? "ins" : "del"))
			children.push(paragraph);
		else if (firstDescendant(paragraph, "r")) open = paragraph;
	}
	close();
	return changed ? { ...element, children } : element;
}

function hasMarker(element: XmlElement, properties: string, marker: string) {
	const props = firstChild(element, properties);
	return props ? firstChild(props, marker) : undefined;
}
