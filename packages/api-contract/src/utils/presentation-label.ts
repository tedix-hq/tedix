import type { OsPresentationCanvasSlide } from "../schemas/os-output-presentation";
import { slideTextWithoutLinks } from "./presentation-links";

export function slideNameFollowsTitle(
	slide: OsPresentationCanvasSlide,
): boolean {
	if (slide.nameMode) return slide.nameMode === "title";
	// Older decks did not record the naming choice. Recognize the editor's
	// defaults and their copies; keep all other stored names.
	return (
		/^Untitled slide(?: copy)*$/.test(slide.name) ||
		(slide.layout === "title" && /^Title(?: copy)*$/.test(slide.name))
	);
}

export function slideNavigationLabel(slide: OsPresentationCanvasSlide): string {
	if (!slideNameFollowsTitle(slide)) return slide.name;
	for (const element of slide.elements) {
		const title = element.type === "title" ? element.text?.trim() : undefined;
		if (title)
			return slideTextWithoutLinks(title.split(/\r?\n/, 1)[0]!).trimEnd();
	}
	return slide.name;
}
