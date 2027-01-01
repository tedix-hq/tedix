/**
 * One question sent to two models: two ordinary chats, and which of them the
 * person kept. Only this browser remembers the pairing; both chats are stored
 * like any other and stay readable without it.
 */
import { NOMINAL_TURN_CREDITS } from "@tedix/api-contract/schemas/billing-credits";
import { useCallback, useSyncExternalStore } from "react";

export type ChatCompareSide = {
	conversationId: string;
	turnId: string;
	modelId: string;
};

export type ChatComparePair = {
	sides: [ChatCompareSide, ChatCompareSide];
	/** The chat the person continues in. */
	kept?: string;
};

const KEPT_PAIRS = 50;
const listeners = new Set<() => void>();
const cache = new Map<string, ChatComparePair[]>();
const NONE: ChatComparePair[] = [];

const storageKey = (workspaceId: string) => `tedix.chat-compare.${workspaceId}`;

function readPairs(workspaceId: string): ChatComparePair[] {
	const cached = cache.get(workspaceId);
	if (cached) return cached;
	let pairs = NONE;
	try {
		const saved: unknown = JSON.parse(
			localStorage.getItem(storageKey(workspaceId)) ?? "[]",
		);
		if (Array.isArray(saved)) pairs = saved as ChatComparePair[];
	} catch {
		// Without storage the pairing lasts until the page closes.
	}
	cache.set(workspaceId, pairs);
	return pairs;
}

function writePairs(workspaceId: string, pairs: ChatComparePair[]): void {
	cache.set(workspaceId, pairs);
	try {
		localStorage.setItem(storageKey(workspaceId), JSON.stringify(pairs));
	} catch {
		// Kept in memory only.
	}
	for (const listener of listeners) listener();
}

export function recordChatCompare(
	workspaceId: string,
	sides: ChatComparePair["sides"],
): void {
	writePairs(workspaceId, [
		{ sides },
		...readPairs(workspaceId).slice(0, KEPT_PAIRS - 1),
	]);
}

function subscribe(listener: () => void) {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

/** The newest comparison this chat is a side of. */
export function useChatCompare(
	workspaceId: string,
	conversationId: string | null,
) {
	const pairs = useSyncExternalStore(
		subscribe,
		() => readPairs(workspaceId),
		() => NONE,
	);
	const pair = conversationId
		? pairs.find(({ sides }) =>
				sides.some((side) => side.conversationId === conversationId),
			)
		: undefined;
	const keep = useCallback(
		(kept: string) =>
			writePairs(
				workspaceId,
				readPairs(workspaceId).map((item) =>
					item.sides.some((side) => side.conversationId === kept)
						? { ...item, kept }
						: item,
				),
			),
		[workspaceId],
	);
	return { pair, keep };
}

/**
 * What asking several models costs, said before sending. Tedix credits use the
 * same planning figure per answer as scheduled runs.
 */
export function compareCostNote(
	ownAi: readonly boolean[],
	local: boolean,
): string {
	const answers = ownAi.length;
	const times = answers === 2 ? "twice" : `${answers} times`;
	const lead = `${answers} models will answer, so this costs about ${times} as much as one.`;
	// A local copy runs the models itself, so it names what Cloud would charge.
	if (local)
		return `${lead} With Tedix models in Tedix Cloud that is about ${answers * NOMINAL_TURN_CREDITS} Tedix credits. This local copy bills nothing.`;
	const paid = ownAi.filter((own) => !own).length;
	const estimate = `about ${paid * NOMINAL_TURN_CREDITS} Tedix credits`;
	if (!paid) return `${lead} It uses your own AI, not Tedix credits.`;
	return `${lead} Estimate: ${estimate}${paid < answers ? ", plus your own AI" : ""}. Long answers can cost more.`;
}
