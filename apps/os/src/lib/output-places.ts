import type { CollabParticipant, CollabSelection } from "@/collab/presence";

/**
 * Where each person is inside an open file. It travels as the selection of
 * the workspace room's presence: the path names the file and a spot in it
 * that only that kind of editor understands, such as a tab or a slide element.
 */
export interface OutputPlace {
	target: string;
	anchor: number;
	head: number;
}
export interface PersonPlace extends OutputPlace {
	outputId: string;
	/** Opaque; the same for one person in every message. */
	key: string;
	name: string;
}

const PREFIX = "place:";
const MAX_TARGET = 300;

const position = (value: unknown): value is number =>
	Number.isSafeInteger(value) && (value as number) >= 0;

/** The app is not trusted: anything that is not a place is refused. */
export function readOutputPlace(value: unknown): OutputPlace | null {
	const { target, anchor, head } = (value ?? {}) as Partial<OutputPlace>;
	return typeof target === "string" &&
		target.length <= MAX_TARGET &&
		position(anchor) &&
		position(head)
		? { target, anchor, head }
		: null;
}

export const placeSelection = (
	outputId: string,
	{ target, anchor, head }: OutputPlace,
): CollabSelection => ({
	path: `${PREFIX}${outputId}:${target}`,
	anchor,
	head,
	// Its editor keeps it current; the room must not move it.
	space: "rich-text",
});

/** Everyone else's place, one in each file they have open. */
export function placesOf(
	participants: readonly CollabParticipant[],
): PersonPlace[] {
	return participants.flatMap((person) => {
		if (person.isSelf) return [];
		const places = new Map<string, PersonPlace>();
		for (const selection of [
			...(person.otherSelections ?? []),
			person.selection,
		]) {
			if (!selection?.path.startsWith(PREFIX)) continue;
			const [outputId = "", ...target] = selection.path
				.slice(PREFIX.length)
				.split(":");
			places.set(outputId, {
				outputId,
				key: person.key,
				name: person.displayName,
				target: target.join(":"),
				anchor: selection.anchor,
				head: selection.head,
			});
		}
		return [...places.values()];
	});
}
