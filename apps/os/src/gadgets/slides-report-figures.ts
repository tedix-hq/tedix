import { slideTextWithoutLinks } from "@tedix/api-contract/utils/presentation-links";
import { germanCopy } from "@/shared/os-copy-de";
import { compareReportFigures } from "../lib/report-figures";
import { mountFigureReview, type FigureSource } from "./office-figure-review";
import type { SlidesContext } from "./slides-context";

type SlideLocation = {
	slide: number;
	elementId?: string;
	offset: number;
	location: string;
};
type SlideDifference = ReturnType<
	typeof compareReportFigures
>["differences"][number] &
	SlideLocation;

export function mountSlidesReportFigures(ctx: SlidesContext, allowed: boolean) {
	const trigger = ctx.button("check-figures");
	trigger.hidden = !allowed;
	if (!allowed) return;
	let source: FigureSource | undefined;
	const review = mountFigureReview<SlideDifference>(ctx.main, ctx.bridge, {
		namespace: "slides.figures",
		source: () => source,
		remember: (selection) => {
			source = selection;
		},
		instructions: germanCopy(
			"Choose two columns with labels and numbers. Use the same labels in slides and speaker notes, for example “Total was 52.” Start a separate line with “Historical:” to keep a past figure out of the check.",
			"Wähle zwei Spalten mit Bezeichnungen und Zahlen. Verwende dieselben Bezeichnungen in Folien und Notizen, etwa „Summe war 52.“ Beginne für frühere Zahlen eine eigene Zeile mit „Historisch:“.",
		),
		changedMessage: germanCopy(
			"The slides changed. Compare again.",
			"Die Folien wurden geändert. Gleiche erneut ab.",
		),
		describe: ({ location, reportValue, sheetValue }, cell) =>
			germanCopy(
				`${location} · ${reportValue} in slides · ${sheetValue} in sheet (${cell})`,
				`${location} · ${reportValue} in Folien · ${sheetValue} in Tabelle (${cell})`,
			),
		jumpLabel: ({ elementId }) =>
			elementId
				? germanCopy("Show on slide", "Auf der Folie zeigen")
				: germanCopy("Show in speaker notes", "In den Notizen zeigen"),
		scan(rows) {
			ctx.commitText();
			ctx.commitNotes();
			const deck = ctx.state.available && ctx.state.deck;
			if (!deck) throw new Error("Slides unavailable");
			const passages: { text: string; position: number }[] = [];
			const locations: SlideLocation[] = [];
			let position = 0;
			deck.slides.forEach((slide, index) => {
				const label = germanCopy(`Slide ${index + 1}`, `Folie ${index + 1}`);
				function add(
					text: string | undefined,
					location: string,
					elementId?: string,
				) {
					let offset = 0;
					for (const line of (text ?? "").split("\n")) {
						if (line.trim()) {
							passages.push({ text: line, position });
							locations.push({ slide: index, elementId, offset, location });
							position += line.length + 1;
						}
						offset += line.length + 1;
					}
				}
				slide.elements.forEach((element, at) => {
					const { props, type, id } = element;
					const location = germanCopy(
						`${label}, element ${at + 1}`,
						`${label}, Element ${at + 1}`,
					);
					const addText = (value: string | undefined) =>
						add(value && slideTextWithoutLinks(value), location, id);
					if (type === "table" && props?.rows) {
						for (const row of props.rows)
							for (const cell of row) add(cell, location, id);
					} else if (type === "card" || type === "box") {
						addText(props?.eyebrow);
						addText(props?.title ?? element.text);
						addText(props?.body);
					} else if (type === "arrow") {
						add(props?.label, location, id);
					} else if (
						!["chart", "image", "svg", "logo", "divider"].includes(type)
					) {
						addText(element.text);
					}
				});
				add(
					slide.notes,
					germanCopy(`${label}, speaker notes`, `${label}, Notizen`),
				);
			});
			const { checked, differences } = compareReportFigures(passages, rows);
			let at = 0;
			return {
				checked,
				differences: differences.map((difference) => {
					while (
						(passages[at + 1]?.position ?? Infinity) <= difference.position
					)
						at++;
					const location = locations[at]!;
					return {
						...difference,
						...location,
						offset:
							location.offset + difference.position - passages[at]!.position,
					};
				}),
				current: () => ctx.state.available && ctx.state.deck === deck,
				jump({ slide, elementId, offset, phrase }) {
					if (ctx.editable) ctx.setMode(true);
					ctx.selectSlide(slide);
					if (elementId) {
						ctx.selectOnly(elementId);
						ctx.render();
						ctx.stage.focus({ preventScroll: true });
					} else if (!ctx.notes.disabled) {
						ctx.notes.focus();
						ctx.notes.setSelectionRange(offset, offset + phrase.length);
					} else {
						ctx.notes.scrollIntoView({ block: "nearest" });
					}
				},
			};
		},
	});
	trigger.onclick = () => void review.show();
	return review;
}
