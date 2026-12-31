import type {
	OsPresentationCanvasSlide,
	OsPresentationDeck,
	OsPresentationElement,
	OsPresentationElementType,
} from "@tedix/api-contract/schemas/os-output-presentation";
import {
	OS_DECK_MAX_SLIDES,
	OS_EDITOR_UNDO_STEPS,
	OS_SLIDE_MAX_ELEMENTS,
} from "@tedix/api-contract/utils/os-output-limits";
import {
	alignSlideElements,
	applySlideElementAction,
	type SlideAlignMode,
	type SlideElementAction,
} from "../lib/slide-element-actions";
import type { SlidesContext } from "./slides-context";
import {
	duplicateCanvasSlide,
	newSlideElement,
	reorderSlide,
	updateElementGeometry,
} from "./slides-engine";
import { LAYOUT_GEOMETRY, slideFromLayout } from "./slides-brand";

/** Repeated nudges within this window undo as one step. */
const GROUP_MS = 800;

/**
 * Every change to the deck goes through here: undo history, slide and element
 * updates, and the toolbar buttons that make them.
 */
export function createSlidesEdit(ctx: SlidesContext) {
	const { state, root, stage, notes, button } = ctx;
	let groupAt = 0;

	function remember() {
		if (!state.deck) return;
		state.history.push(state.deck);
		if (state.history.length > OS_EDITOR_UNDO_STEPS) state.history.shift();
		state.future = [];
	}
	function updateSlide(next: OsPresentationCanvasSlide, inheritLayout = false) {
		state.deck = {
			...state.deck!,
			slides: state.deck!.slides.map((slide) => {
				if (slide.id !== next.id) return slide;
				if (inheritLayout || slide.elements === next.elements) return next;
				const previous = new Map(slide.elements.map((row) => [row.id, row]));
				return {
					...next,
					elements: next.elements.map((element) => {
						const old = previous.get(element.id);
						if (!element.placeholderId || !old || old === element)
							return element;
						const changes = LAYOUT_GEOMETRY.filter(
							(key) => old[key] !== element[key],
						);
						return changes.length
							? {
									...element,
									layoutOverrides: [
										...new Set([...(old.layoutOverrides ?? []), ...changes]),
									],
								}
							: element;
					}),
				};
			}),
		};
	}
	function updateElements(next: OsPresentationElement[]) {
		const slide = ctx.active();
		if (!slide) return;
		const byId = new Map(next.map((element) => [element.id, element]));
		updateSlide({
			...slide,
			elements: slide.elements.map(
				(element) => byId.get(element.id) ?? element,
			),
		});
	}
	function updateElement(next: OsPresentationElement) {
		updateElements([next]);
	}
	/**
	 * Apply one edit as one undo step. Edits that share a `together` name and
	 * follow each other closely (arrow-key nudges, dragging in a color picker)
	 * share a single step.
	 */
	function mutate(action: () => void, together = "") {
		if (!ctx.canWrite() || !state.deck) return;
		const now = Date.now();
		if (!together || together !== state.group || now - groupAt > GROUP_MS)
			remember();
		state.group = together;
		groupAt = now;
		action();
		ctx.changed();
		ctx.render();
	}
	function travel(from: OsPresentationDeck[], to: OsPresentationDeck[]) {
		if (!state.deck || !from.length || !ctx.canWrite()) return;
		ctx.commitText();
		to.push(state.deck);
		state.deck = from.pop()!;
		state.group = "";
		ctx.changed();
		ctx.render();
	}
	function elementAction(action: SlideElementAction) {
		const slide = ctx.active();
		if (!slide || !ctx.canWrite()) return;
		const result = applySlideElementAction(action, slide, [...state.selection]);
		if (!result?.slide) return;
		mutate(() => {
			updateSlide(result.slide!);
			state.selection = new Set(result.selectedIds);
			if (action === "paste" || action === "duplicate")
				state.fresh = new Set(result.selectedIds);
		});
	}
	const sameType = (
		slide: OsPresentationCanvasSlide,
		type: OsPresentationElementType,
	) => slide.elements.filter((element) => element.type === type).length;
	function addElement(element: OsPresentationElement) {
		mutate(() => {
			const slide = ctx.active()!;
			updateSlide({ ...slide, elements: [...slide.elements, element] });
			ctx.selectOnly(element.id);
			state.fresh = new Set([element.id]);
		});
	}
	function insertElement(type: OsPresentationElementType, line = false) {
		const slide = ctx.active();
		if (!slide || slide.elements.length >= OS_SLIDE_MAX_ELEMENTS) return;
		const element = newSlideElement(type, sameType(slide, type));
		if (line) element.props = { ...element.props, arrowhead: "none" };
		addElement(element);
		// Ready for arrow keys and typing shortcuts straight away.
		stage.focus({ preventScroll: true });
	}
	function placeSlides(added: OsPresentationCanvasSlide[], after?: string) {
		const first = added[0];
		if (!first) return;
		mutate(() => {
			const slides = [...state.deck!.slides];
			const index = slides.findIndex((row) => row.id === after);
			slides.splice(index < 0 ? slides.length : index + 1, 0, ...added);
			state.deck = { ...state.deck!, activeSlideId: first.id, slides };
			state.viewedId = first.id;
			ctx.selectOnly();
			state.lastNav = Date.now();
		});
	}
	function addSlide(layout?: string) {
		if (!state.deck || state.deck.slides.length >= OS_DECK_MAX_SLIDES) return;
		const previous = state.deck;
		placeSlides([slideFromLayout(previous, layout)], ctx.active()?.id);
	}
	function duplicateSlide(id: string) {
		const slide = state.deck?.slides.find((row) => row.id === id);
		if (slide && state.deck!.slides.length < OS_DECK_MAX_SLIDES)
			placeSlides([duplicateCanvasSlide(slide)], id);
	}
	function deleteSlide(id: string) {
		const index =
			state.deck?.slides.findIndex((slide) => slide.id === id) ?? -1;
		if (index < 0) return;
		const current = ctx.active()?.id;
		mutate(() => {
			let slides = state.deck!.slides.filter((slide) => slide.id !== id);
			// A deck always keeps one slide: the last one gives way to a blank cover.
			if (!slides.length) slides = [slideFromLayout(state.deck!)];
			if (current === id) {
				state.viewedId = slides[Math.min(index, slides.length - 1)]?.id;
				ctx.selectOnly();
				state.lastNav = Date.now();
			}
			state.deck = {
				...state.deck!,
				slides,
				activeSlideId:
					state.deck!.activeSlideId === id
						? (state.viewedId ?? slides[0]?.id ?? "empty-deck")
						: state.deck!.activeSlideId,
			};
		});
	}
	function moveSlide(id: string, to: number) {
		const from = state.deck?.slides.findIndex((slide) => slide.id === id) ?? -1;
		if (from < 0 || to === from || to < 0 || to >= state.deck!.slides.length)
			return;
		mutate(() => {
			state.deck = reorderSlide(state.deck!, from, to);
		});
	}
	function selectSlide(index: number, focus = false) {
		ctx.commitText();
		const slide = state.deck?.slides[index];
		if (!slide) return;
		state.viewedId = slide.id;
		ctx.selectOnly();
		state.lastNav = Date.now();
		ctx.render();
		if (focus) ctx.focusThumb(slide.id);
	}
	/** Move the chosen slides one place, as one change, for touch and hidden lists. */
	function moveSlides(ids: ReadonlySet<string>, by: 1 | -1) {
		ctx.commitText();
		commitNotes();
		const places = (state.deck?.slides ?? []).flatMap((slide, index) =>
			ids.has(slide.id) ? [index] : [],
		);
		const last = (state.deck?.slides.length ?? 0) - 1;
		if (!places.length || places.some((at) => at + by < 0 || at + by > last))
			return;
		if (by > 0) places.reverse();
		mutate(() => {
			for (const at of places)
				state.deck = reorderSlide(state.deck!, at, at + by);
		});
	}
	function commitNotes() {
		const slide = ctx.active();
		if (slide && ctx.canWrite() && notes.value !== (slide.notes ?? ""))
			mutate(() => updateSlide({ ...ctx.active()!, notes: notes.value }));
	}
	/** Notes are part of the presentation as they are written, as one undo step. */
	function writeNotes() {
		const slide = ctx.active();
		if (!slide || !ctx.canWrite()) return;
		if (state.group !== `notes:${slide.id}`) remember();
		state.group = `notes:${slide.id}`;
		updateSlide({ ...slide, notes: notes.value });
		ctx.changed(true);
		ctx.controls();
	}
	/** Line up or evenly space the selection, as one change. */
	function alignSelection(mode: SlideAlignMode) {
		const chosen = ctx.selectedElements();
		const moves = alignSlideElements(chosen, mode);
		if (!moves.length) return;
		const byId = new Map(chosen.map((element) => [element.id, element]));
		mutate(() =>
			updateElements(
				moves.map(({ id, x, y }) =>
					updateElementGeometry(byId.get(id)!, { x, y }),
				),
			),
		);
	}

	// Toolbar and menu buttons that make these changes.
	button("undo").onclick = () => travel(state.history, state.future);
	button("redo").onclick = () => travel(state.future, state.history);
	button("add-slide").onclick = () => addSlide();
	for (const item of root.querySelectorAll<HTMLButtonElement>("[data-insert]"))
		item.onclick = () =>
			insertElement(
				item.dataset.insert as OsPresentationElementType,
				item.hasAttribute("data-line"),
			);
	for (const [id, action] of [
		["duplicate-element", "duplicate"],
		["delete-element", "delete"],
		["backward", "backward"],
		["forward", "forward"],
	] as const)
		button(id).onclick = () => elementAction(action);
	for (const item of root.querySelectorAll<HTMLButtonElement>("[data-align]"))
		item.onclick = () => alignSelection(item.dataset.align as SlideAlignMode);
	notes.oninput = writeNotes;

	return {
		remember,
		updateSlide,
		updateElements,
		updateElement,
		mutate,
		travel,
		elementAction,
		addElement,
		insertElement,
		addSlide,
		duplicateSlide,
		placeSlides,
		deleteSlide,
		moveSlide,
		moveSlides,
		selectSlide,
		commitNotes,
		alignSelection,
		sameType,
	};
}
