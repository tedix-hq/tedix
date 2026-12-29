import type {
	OsOutputCommentThread,
	SlidePlace,
} from "../schemas/os-output-comments";
import type { OsPresentationDeck } from "../schemas/os-output-presentation";
import { slideNavigationLabel } from "./presentation-label";

const QUOTE_MAX = 500;

/** Where in a file a comment is, in words; a document's passage needs none. */
export function commentPlaceLabel(
	anchor: OsOutputCommentThread["anchor"],
): string | undefined {
	if (anchor.kind === "cells")
		return `${anchor.cells.sheetName} · ${anchor.cells.range}`;
	return anchor.kind === "slide" ? `Slide ${anchor.slide.number}` : undefined;
}

/** What a comment is about, in the words it last had. */
export function commentQuote(anchor: OsOutputCommentThread["anchor"]): string {
	if (anchor.kind === "text") return anchor.passage.text;
	return anchor.kind === "cells" ? anchor.cells.text : anchor.slide.text;
}

/** A slide or one element of it, wherever it is in the deck now. */
export function slidePlaceOf(
	deck: OsPresentationDeck,
	{ slideId, elementId }: Pick<SlidePlace, "slideId" | "elementId">,
): SlidePlace | null {
	const index = deck.slides.findIndex(({ id }) => id === slideId);
	const slide = deck.slides[index];
	if (!slide) return null;
	const place = { slideId, number: index + 1 };
	if (elementId === undefined)
		return { ...place, text: slideNavigationLabel(slide).slice(0, QUOTE_MAX) };
	const element = slide.elements.find(({ id }) => id === elementId);
	if (!element) return null;
	const { props } = element;
	const text = [
		element.text,
		props?.eyebrow,
		props?.title,
		props?.body,
		props?.label,
		...(props?.rows ?? []).map((row) => row.join("\t")),
	]
		.filter(Boolean)
		.join("\n");
	return { ...place, elementId, text: text.slice(0, QUOTE_MAX) };
}
