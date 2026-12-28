import type { OsPresentationDeck } from "@tedix/api-contract/schemas/os-output-presentation";
import { projectDeck } from "@tedix/api-contract/utils/os-output-content";
import type { PresentationContent } from "@tedix/api-contract/schemas/os-output-content";
import {
	createLandedChanges,
	LANDED_SHOWN_MS,
	LANDED_UNDO_MS,
} from "../lib/landed-changes";
import { NO_TEXT, type SlidesContext } from "./slides-context";
import { deckOf, slidesProjections } from "./slides-sync-patch";

export function createSlidesSyncChanges(ctx: SlidesContext) {
	const { state, updates, canWrite, keepSelection, remember, render } = ctx;
	const landed = createLandedChanges<PresentationContent>(slidesProjections);
	const highlights = createSlidesChangeHighlights(ctx);
	let offerTimer: ReturnType<typeof setTimeout> | undefined;
	let offering = false;

	function showChoice(
		key: string,
		text: string,
		options: [string, () => void][],
	) {
		if (updates.dataset.key === key) return;
		updates.dataset.key = key;
		const prompt = document.createElement("span");
		prompt.textContent = text;
		updates.replaceChildren(
			prompt,
			...options.map(([label, choose]) => {
				const option = document.createElement("button");
				option.type = "button";
				option.textContent = label;
				option.onclick = choose;
				return option;
			}),
		);
	}

	function clearNotice() {
		offering = false;
		delete updates.dataset.key;
		updates.replaceChildren();
	}

	/** Someone else's save landed on screen; offer undo for an agent's. */
	function land(
		before: OsPresentationDeck | undefined,
		agent: boolean,
		dirty: boolean,
		conflict: boolean,
	) {
		if (
			!state.deck ||
			!before ||
			JSON.stringify(before) === JSON.stringify(state.deck)
		)
			return;
		landed.add(projectDeck(before), projectDeck(state.deck), agent);
		highlights.light(before, dirty);
		offering = agent && canWrite();
		clearTimeout(offerTimer);
		if (offering && !conflict)
			showChoice("undo", "An agent changed this presentation.", [
				["Undo agent change", undoLanded],
			]);
		if (offering)
			offerTimer = setTimeout(() => {
				offering = false;
				ctx.refreshExternal();
			}, LANDED_UNDO_MS);
	}

	/** Undo the agent's change by making a new edit the person can undo. */
	function undoLanded() {
		if (!state.deck || !canWrite() || state.editing) return;
		const content = landed.undo(projectDeck(state.deck));
		if (!content) return;
		const before = state.deck;
		remember();
		state.group = "";
		state.deck = deckOf(content);
		keepSelection();
		ctx.changed();
		highlights.light(before, true);
		render();
		ctx.message("Agent change undone.", false, 1600);
	}

	return {
		land,
		light: highlights.light,
		showChoice,
		clearNotice,
		clearLanded() {
			landed.clear();
			if (offering) clearNotice();
		},
		undoLanded,
		canUndoLanded: () => offering && landed.undoable,
		disconnect() {
			clearTimeout(offerTimer);
			highlights.disconnect();
		},
	};
}

const FOLLOW_AFTER_NAV_MS = 2_500;

/** Keep the current slide in view and highlight changes after a save lands. */
function createSlidesChangeHighlights(ctx: SlidesContext) {
	const {
		state,
		root,
		inspector,
		presenter,
		canWrite,
		active,
		selectOnly,
		render,
	} = ctx;
	let litTimer: ReturnType<typeof setTimeout> | undefined;

	// Hold the slide by id through reordering. If it was deleted, take
	// the slide now at its place.
	function keepView(before: OsPresentationDeck, deck: OsPresentationDeck) {
		const shown =
			before.slides.find((slide) => slide.id === state.viewedId) ??
			before.slides.find((slide) => slide.id === before.activeSlideId) ??
			before.slides[0];
		if (!shown) return;
		if (deck.slides.some((slide) => slide.id === shown.id)) {
			state.viewedId = shown.id;
			return;
		}
		const at = before.slides.indexOf(shown);
		state.viewedId = deck.slides[Math.min(at, deck.slides.length - 1)]?.id;
		selectOnly();
	}

	// Readers and presenters stay put, as do editors who are busy or
	// who chose a slide in the last 2.5 seconds.
	function canFollow(dirty: boolean) {
		const focused = document.activeElement;
		return (
			canWrite() &&
			presenter.hidden &&
			!state.selection.size &&
			!dirty &&
			!state.pointer &&
			!state.editing &&
			Date.now() - state.lastNav > FOLLOW_AFTER_NAV_MS &&
			!root.querySelector(".slides-menu:not([hidden])") &&
			!(
				focused instanceof HTMLElement &&
				inspector.contains(focused) &&
				focused.matches("input,textarea,select,[contenteditable=true]")
			)
		);
	}

	function light(before: OsPresentationDeck | undefined, dirty: boolean) {
		if (!state.deck || !before) return;
		keepView(before, state.deck);
		const old = new Map(before.slides.map((slide) => [slide.id, slide]));
		const found = new Map<string, Set<string>>();
		for (const slide of state.deck.slides) {
			const was = old.get(slide.id);
			if (was && JSON.stringify(was) === JSON.stringify(slide)) continue;
			const known = new Map(
				(was?.elements ?? []).map((element) => [
					element.id,
					JSON.stringify(element),
				]),
			);
			found.set(
				slide.id,
				new Set(
					slide.elements
						.filter(
							(element) => known.get(element.id) !== JSON.stringify(element),
						)
						.map((element) => element.id),
				),
			);
		}
		if (!found.size) return;
		state.lit = found;
		// Text changed on the slide in view lights up word by word.
		const here = active();
		const was = here && old.get(here.id);
		state.words = new Map(
			(here?.elements ?? []).flatMap((element) => {
				const previous = was?.elements.find((row) => row.id === element.id);
				return previous &&
					!NO_TEXT.includes(element.type) &&
					found.get(here!.id)?.has(element.id)
					? [[element.id, previous] as const]
					: [];
			}),
		);
		if (canFollow(dirty) && !found.has(active()?.id ?? ""))
			state.viewedId = found.keys().next().value;
		clearTimeout(litTimer);
		litTimer = setTimeout(() => {
			state.lit = new Map();
			render();
		}, LANDED_SHOWN_MS + 1_600);
	}

	return { light, disconnect: () => clearTimeout(litTimer) };
}
