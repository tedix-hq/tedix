import { WORD_FIELD_TAG } from "./office-file-format";
import {
	attr,
	childElements,
	descendants,
	firstChild,
	localName,
	xmlText,
	type XmlElement,
} from "./office-xml";
import { DOCUMENT_FIELD_KINDS } from "./os-document-template";

/** A Tedix field whose Word content control still shows the placeholder. */
export function emptyWordField(control: XmlElement) {
	const properties = firstChild(control, "sdtPr");
	if (!properties) return;
	const placeholder = firstChild(properties, "showingPlcHdr");
	if (!placeholder || /^(0|false|off)$/i.test(attr(placeholder, "val") ?? ""))
		return;
	const value = (name: string) => {
		const tag = firstChild(properties, name);
		return tag && attr(tag, "val");
	};
	const name = value("alias");
	const tag = value("tag");
	const kind = DOCUMENT_FIELD_KINDS.find(
		(each) => tag === WORD_FIELD_TAG + each,
	);
	if (!name || !kind) return;
	let text = "";
	for (const run of descendants(control, "r"))
		for (const part of childElements(run))
			if (["t", "delText"].includes(localName(part.name)))
				text += xmlText(part);
	return text === name ? { name, kind } : undefined;
}
