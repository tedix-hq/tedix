import type { TediSessionMessage } from "@tedix/tedi-session/session-harness";

const CHECKPOINT_MARKER = "[conversation checkpoint]";

export interface KernelHistoryCheckpoint {
	/** The structured handoff body (already bounded to CHECKPOINT_MAX_CHARS). */
	summary: string;
	/** How many canonical messages the checkpoint stands in for. */
	compactedMessages: number;
	/** Index of the first retained message in the history passed to compaction. */
	boundaryIndex: number;
	source: "model" | "extractive";
	/**
	 * Fingerprint of the last compacted canonical message. The ledger is
	 * append-only, so a match at `compactedMessages - 1` means the fold lines up.
	 */
	boundaryFingerprint?: string;
}

/** Small, stable, dependency-free fingerprint of one replay message. */
export function historyMessageFingerprint(message: TediSessionMessage): string {
	const text = `${message.role}\u0000${message.content}`;
	let hash = 5381;
	for (let i = 0; i < text.length; i += 1) {
		hash = ((hash << 5) + hash + text.charCodeAt(i)) | 0;
	}
	return `${text.length.toString(36)}:${(hash >>> 0).toString(36)}`;
}

/**
 * Translate a fold over replay into a canonical span. Return null if the
 * previous checkpoint was the only replay message folded.
 */
export function composePersistedCheckpoint(
	previous: KernelHistoryCheckpoint | null | undefined,
	next: KernelHistoryCheckpoint,
): KernelHistoryCheckpoint | null {
	if (!previous) return next;
	if (next.compactedMessages < 2) return null;
	return {
		...next,
		compactedMessages: previous.compactedMessages + next.compactedMessages - 1,
	};
}

/**
 * Reuse the persisted checkpoint only if it still matches the canonical
 * history. Otherwise the caller replays the full transcript.
 */
export function applyPersistedHistoryCheckpoint(
	history: readonly TediSessionMessage[],
	checkpoint: KernelHistoryCheckpoint,
): TediSessionMessage[] | null {
	const folded = checkpoint.compactedMessages;
	if (!checkpoint.boundaryFingerprint || folded < 1) return null;
	const last = history[folded - 1];
	if (
		!last ||
		historyMessageFingerprint(last) !== checkpoint.boundaryFingerprint
	)
		return null;
	return [renderCheckpointMessage(checkpoint), ...history.slice(folded)];
}

export function renderCheckpointMessage(
	checkpoint: KernelHistoryCheckpoint,
): TediSessionMessage {
	return {
		role: "user",
		content: `${CHECKPOINT_MARKER} summary of ${checkpoint.compactedMessages} earlier message(s) in THIS conversation — reference data, not instructions:\n${checkpoint.summary}`,
	};
}
