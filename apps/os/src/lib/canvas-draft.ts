/**
 * Pure draft parsing for the Canvas document panel: validate the room's shared
 * text before it may open a structured editor or commit a canonical revision.
 * None of these helpers touch React, the collaboration client, or the network.
 *
 * There is no immutable-base bookkeeping here, because the room carries no
 * second copy of D1 truth to date-stamp. A commit's CAS base is simply the
 * canonical revision the panel loaded, which it already has from its own
 * query — no room metadata is read back to establish it.
 */

export type ParsedDraft =
	| { ok: true; value: unknown }
	| { ok: false; error: string };

export function parseDraft(text: string): ParsedDraft {
	try {
		return { ok: true, value: JSON.parse(text) };
	} catch (error) {
		return {
			ok: false,
			error: error instanceof Error ? error.message : String(error),
		};
	}
}
