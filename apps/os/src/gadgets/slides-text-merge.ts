import type { OsPresentationDeck } from "@tedix/api-contract/schemas/os-output-presentation";
import { type Node, Schema } from "@tiptap/pm/model";
import { EditorState, TextSelection } from "@tiptap/pm/state";
import { type Step, Transform } from "@tiptap/pm/transform";
import {
	receiveSteps,
	sharedEditing,
	stepKey,
	stepsBetween,
	unsentSteps,
} from "@tedix/document-model/steps";

/** The text of one box or note, as the shared editing code reads it. */
const schema = new Schema({
	nodes: { doc: { content: "text*" }, text: {} },
});
const docOf = (text: string) =>
	schema.node("doc", null, text ? schema.text(text) : []);

export type SlideTextField = "text" | "eyebrow" | "title" | "body" | "notes";
export const slideTextKey = (
	slideId: string,
	elementId: string,
	field: SlideTextField,
) => JSON.stringify([slideId, elementId, field]);

/** Go through every text people write in a deck; `set` replaces one. */
function mapTexts(
	deck: OsPresentationDeck,
	set: (key: string, text: string) => string,
): OsPresentationDeck {
	const next = <T extends string | undefined>(
		slideId: string,
		elementId: string,
		field: SlideTextField,
		text: T,
	) => set(slideTextKey(slideId, elementId, field), text ?? "") || text;
	return {
		...deck,
		slides: deck.slides.map((slide) => {
			const notes = next(slide.id, "", "notes", slide.notes);
			return {
				...slide,
				...(notes === slide.notes ? {} : { notes }),
				elements: slide.elements.map((element) => {
					const text = next(slide.id, element.id, "text", element.text);
					const props = { ...element.props };
					let changed = false;
					for (const field of ["eyebrow", "title", "body"] as const) {
						const value = next(slide.id, element.id, field, props[field]);
						changed ||= value !== props[field];
						props[field] = value;
					}
					return {
						...element,
						...(text === element.text ? {} : { text }),
						...(changed ? { props } : {}),
					};
				}),
			};
		}),
	};
}
function textsOf(deck: OsPresentationDeck): Map<string, string> {
	const texts = new Map<string, string>();
	mapTexts(deck, (key, text) => {
		texts.set(key, text);
		return text;
	});
	return texts;
}

/**
 * The smallest steps from one text to another. Typing is always one change,
 * also when the new words share a space with the ones they replace.
 */
function textSteps(before: Node, text: string, typed = false): readonly Step[] {
	const old = before.textContent;
	let start = 0;
	while (start < old.length && old[start] === text[start]) start++;
	let end = 0;
	while (
		end < Math.min(old.length, text.length) - start &&
		old[old.length - 1 - end] === text[text.length - 1 - end]
	)
		end++;
	// Changes in several places: each stays apart, word by word.
	if (!typed && old.length - end > start && text.length - end > start)
		return stepsBetween(before, docOf(text));
	const added = text.slice(start, text.length - end);
	return new Transform(before).replaceWith(
		start,
		old.length - end,
		added ? schema.text(added) : [],
	).steps;
}

/** The text after these edits, with the caret behind the last one. */
function written(state: EditorState, text: string, typed = false): EditorState {
	if (state.doc.textContent === text) return state;
	const { tr } = state;
	for (const step of textSteps(state.doc, text, typed)) tr.step(step);
	let end = 0;
	tr.steps
		.at(-1)!
		.getMap()
		.forEach((_from, _to, _start, to) => (end = to));
	return state.apply(tr.setSelection(TextSelection.create(tr.doc, end)));
}

/** `state` once others' text is the saved copy under its unsaved edits. */
function received(
	state: EditorState,
	saved: string,
	text: string,
): EditorState {
	const steps = textSteps(docOf(saved), text);
	if (!steps.length) return state;
	const { tr, putBack } = receiveSteps(
		state,
		steps,
		steps.map((_, index) => `saved:${index}`),
	);
	const next = state.apply(tr);
	return putBack ? next.apply(putBack(next)) : next;
}

const create = (saved: string) =>
	EditorState.create({ doc: docOf(saved), plugins: sharedEditing() });

/** What both wrote in one text since `saved`. */
export const mergeSlideText = (saved: string, mine: string, theirs: string) =>
	received(written(create(saved), mine), saved, theirs).doc.textContent;

/** The text field someone is writing in. */
export interface OpenSlideText {
	key: string;
	start: number;
	end: number;
}

/**
 * Two people writing in one text box or note. Documents share every edit
 * (`../collab/doc-steps`); a presentation shares saves. The same rules apply
 * between two saves: what others saved goes first, this person's unsaved
 * edits follow behind it, and the text each of them writes stays together.
 */
export function createSlideTexts() {
	// Texts changed here, each as the saved copy with the unsaved edits on it.
	const states = new Map<string, EditorState>();

	const stateOf = (key: string, saved: string) => {
		let state = states.get(key);
		if (!state) {
			state = create(saved);
			states.set(key, state);
		}
		return state;
	};

	/** Take note of what was written here since the `saved` copy. */
	function note(
		saved: OsPresentationDeck,
		deck: OsPresentationDeck,
		typed = false,
	) {
		const before = textsOf(saved);
		for (const [key, text] of textsOf(deck)) {
			const known = before.get(key);
			if (known === undefined || (!states.has(key) && known === text)) continue;
			states.set(key, written(stateOf(key, known), text, typed));
		}
	}

	return {
		note,
		/** Remember what a save sends; call the result once it is stored. */
		sending(): () => void {
			const sent = [...states].map(
				([key, state]) => [key, unsentSteps(state)] as const,
			);
			return () => {
				for (const [key, steps] of sent) {
					const state = states.get(key);
					if (state && steps.length)
						states.set(
							key,
							state.apply(
								receiveSteps(
									state,
									steps,
									steps.map((step) => stepKey(step)!),
								).tr,
							),
						);
				}
			};
		},
		/**
		 * The merged deck with both people's text in it, and where the caret of
		 * the open field goes.
		 */
		merge(
			saved: OsPresentationDeck,
			latest: OsPresentationDeck,
			merged: OsPresentationDeck,
			open?: OpenSlideText,
		): { deck: OsPresentationDeck; open?: OpenSlideText } {
			const before = textsOf(saved);
			const theirs = textsOf(latest);
			if (open && before.has(open.key)) {
				const state = stateOf(open.key, before.get(open.key)!);
				const size = state.doc.content.size;
				states.set(
					open.key,
					state.apply(
						state.tr.setSelection(
							TextSelection.create(
								state.doc,
								Math.min(open.start, size),
								Math.min(open.end, size),
							),
						),
					),
				);
			}
			for (const [key, old] of states) {
				const text = theirs.get(key);
				if (text === undefined) {
					// They removed it: what is left of it is this person's alone.
					states.delete(key);
					continue;
				}
				states.set(key, received(old, before.get(key) ?? "", text));
			}
			const deck = mapTexts(
				merged,
				(key, text) => states.get(key)?.doc.textContent ?? text,
			);
			const selection = open && states.get(open.key)?.selection;
			return {
				deck,
				...(open && selection
					? {
							open: { key: open.key, start: selection.from, end: selection.to },
						}
					: {}),
			};
		},
		/** Forget everything written here: another copy is on screen. */
		clear: () => states.clear(),
	};
}
