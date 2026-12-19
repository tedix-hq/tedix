import type { SessionEntryMessageRow } from "@tedix/db/queries/durable-sqlite/session-entries";
import type { TediSessionTurn } from "./session-harness";

/**
 * Match the ledger's `{runId}:{seq}` event IDs: user turns use sequence 0
 * and assistant turns use sequence 2. A retried turn dedups in both stores.
 */
export function deriveIdempotencyKey(
	runId: string,
	role: "user" | "assistant",
): string {
	const seq = role === "user" ? 0 : 2;
	return `${runId}:${seq}`;
}

/** Stable entry ID for turns appended without an idempotency key. */
export function deriveEntryId(turn: TediSessionTurn): string {
	return `${turn.sessionKey ?? ""}:${turn.ts}:${turn.role}`;
}

/** Preserve the timestamp the harness uses to join the turn to the ledger. */
export function rowToTurn(row: SessionEntryMessageRow): TediSessionTurn {
	return {
		role: row.role === "assistant" ? "assistant" : "user",
		content: row.content,
		sessionKey: row.session_key,
		ts: row.ts,
		...(row.model_provider && row.model_id
			? {
					modelIdentity: {
						provider: row.model_provider,
						model: row.model_id,
					},
				}
			: {}),
	};
}

/** Convert newest-first rows to the harness's oldest-first recent suffix. */
export function selectRecentWindow(
	rowsDesc: ReadonlyArray<SessionEntryMessageRow>,
	max: number,
): TediSessionTurn[] {
	const capped = max > 0 ? rowsDesc.slice(0, max) : [...rowsDesc];
	return capped.map(rowToTurn).reverse();
}
