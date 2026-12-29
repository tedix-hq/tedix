import {
	childElements,
	firstChild,
	localName,
	scanXml,
	type XmlElement,
	type relationships,
} from "./office-xml";
import type { ZipReader } from "./office-zip";

const textRunParts = new Set(["rPr", "t", "delText", "tab", "br", "cr"]);
const otherStories = new Set([
	"header",
	"footer",
	"footnotes",
	"endnotes",
	"comments",
	"glossaryDocument",
]);

function isRevision(name: string) {
	return (
		/^(ins|del|moveFrom|moveTo|cellIns|cellDel|cellMerge|conflictIns|conflictDel)$/.test(
			name,
		) ||
		/^(numbering|tblGrid|\w+Pr(?:Ex)?)Change$/.test(name) ||
		/^(move(?:From|To)|customXml(?:Ins|Del|MoveFrom|MoveTo|ConflictIns|ConflictDel))Range(?:Start|End)$/.test(
			name,
		)
	);
}

/** Only inline insertions/deletions of text can be converted in both states. */
export async function inspectWordRevisions(
	body: XmlElement,
	zip: ZipReader,
	rels: ReturnType<typeof relationships>,
) {
	let hasTextRevisions = false;
	const hasUnsupportedRevision = (
		element: XmlElement,
		inTextBox = false,
	): boolean => {
		const parent = localName(element.name);
		const insideTextBox = inTextBox || parent === "txbxContent";
		for (const child of childElements(element)) {
			const name = localName(child.name);
			if (isRevision(name)) {
				if (
					(name !== "ins" && name !== "del") ||
					insideTextBox ||
					(parent !== "p" && parent !== "hyperlink") ||
					!childElements(child).every(
						(run) =>
							localName(run.name) === "r" &&
							childElements(run).every((part) =>
								textRunParts.has(localName(part.name)),
							),
					)
				)
					return true;
				hasTextRevisions = true;
			}
			if (hasUnsupportedRevision(child, insideTextBox)) return true;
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

/**
 * Project a parsed body without editing the upload. The default view also
 * removes deleted/moved-away content before generic text and table traversal.
 */
export function projectWordRevisions(
	element: XmlElement,
	previous = false,
): XmlElement {
	let changed = false;
	const children = element.children.flatMap<XmlElement | string>((child) => {
		if (typeof child === "string") return [child];
		const name = localName(child.name);
		if (
			(previous
				? name === "ins"
				: name === "del" || name === "moveFrom" || name === "conflictDel") ||
			(!previous &&
				((name === "tr" && hasMarker(child, "trPr", "del")) ||
					(name === "tc" && hasMarker(child, "tcPr", "cellDel"))))
		) {
			changed = true;
			return [];
		}
		const projected = projectWordRevisions(child, previous);
		if (previous && name === "del") {
			changed = true;
			return projected.children;
		}
		if (previous && name === "delText") {
			changed = true;
			return [{ ...projected, name: "t" }];
		}
		if (projected !== child) changed = true;
		return [projected];
	});
	return changed ? { ...element, children } : element;
}

function hasMarker(element: XmlElement, properties: string, marker: string) {
	const props = firstChild(element, properties);
	return props && firstChild(props, marker);
}
