import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import type { DeckCardDraft } from "@/components/deck-presentation-context";
import { workHref } from "@/lib/work-home-search";

/** The question an answer belongs to; a new version may ask something else. */
export interface AnswerTarget {
	/** The card's id in the Decisions deck; a request uses its own id. */
	id: string;
	version: number;
	title: string;
}

/** An answer the person gave that Tedix did not save. */
export interface UnsavedAnswer {
	target?: AnswerTarget;
	/** When it was refused, so a second refusal counts as new. */
	at: number;
	/** Why it was not saved, when no newer note explains it. */
	message?: string;
	/** The newer note's time; answering again binds the answer to it. */
	through?: string;
	note?: string;
	actionId: string;
	/** What the answer said; a yes given in the deck has no typed text. */
	body: string;
	reason?: string;
	/** The answer held edits that the draft below does not carry. */
	hasEdits: boolean;
	draft: DeckCardDraft;
}

type Answers = ReadonlyMap<string, UnsavedAnswer>;

/**
 * Kept for the browser tab, outside the card: a deck removes the card before
 * the save is confirmed, and a person may leave before the refusal arrives.
 */
let answers: Answers = new Map();
/** Unsaved answers that no card or list on screen shows. */
let unseen: Answers = answers;
/** Cards and lists on screen that show an unsaved answer themselves. */
const showing = new Map<string, number>();
const EVERY_ANSWER = "*";
const listeners = new Set<() => void>();

const subscribe = (listener: () => void) => {
	listeners.add(listener);
	return () => void listeners.delete(listener);
};
const readAnswers = () => answers;
const readUnseen = () => unseen;

function changed() {
	const next = new Map(
		showing.get(EVERY_ANSWER)
			? []
			: [...answers].filter(([id]) => !showing.get(id)),
	);
	if (
		next.size !== unseen.size ||
		[...next].some(([id, answer]) => unseen.get(id) !== answer)
	)
		unseen = next;
	for (const listener of listeners) listener();
}

export function setUnsavedAnswer(id: string, value: UnsavedAnswer | null) {
	if (!value && !answers.has(id)) return;
	const next = new Map(answers);
	if (value) next.set(id, value);
	else next.delete(id);
	answers = next;
	changed();
}

export function unsavedAnswerHref(id: string) {
	const [kind, rest] = id.split(":");
	return rest === undefined
		? `/work/interactions/${id}`
		: workHref({
				tab: "needs-you",
				type: "approvals",
				[kind === "work-approval" ? "proposal" : "approval"]: rest,
			});
}

function useShowing(id: string | undefined) {
	useEffect(() => {
		if (!id) return;
		showing.set(id, (showing.get(id) ?? 0) + 1);
		changed();
		return () => {
			showing.set(id, showing.get(id)! - 1);
			changed();
		};
	}, [id]);
}

/** One card's unsaved answer. A card without a target forgets it on leaving. */
export function useUnsavedAnswer(target: AnswerTarget | undefined) {
	const all = useSyncExternalStore(subscribe, readAnswers, readAnswers);
	const [own, setOwn] = useState<UnsavedAnswer | null>(null);
	const id = target?.id;
	useShowing(id);
	const set = useCallback(
		(value: UnsavedAnswer | null) =>
			id ? setUnsavedAnswer(id, value) : setOwn(value),
		[id],
	);
	return [id ? (all.get(id) ?? null) : own, set] as const;
}

/** Every unsaved answer, for a list that shows them itself. */
export function useUnsavedAnswers() {
	useShowing(EVERY_ANSWER);
	return useSyncExternalStore(subscribe, readAnswers, readAnswers);
}

/** The unsaved answers a person cannot see where they are now. */
export const useUnseenUnsavedAnswers = () =>
	useSyncExternalStore(subscribe, readUnseen, readUnseen);
