/**
 * Pure branch logic over session entries: the entry types, branch walking,
 * fingerprinting, the read-time compaction projection and the compaction cut
 * point. No SQL or storage access, so it can be tested and reused on its own.
 */

import { selectRetainIndex } from "@tedix/context-core/compaction-boundary";
import { countTokens } from "@tedix/context-core/tokens";
import type {
	TediSessionContextEntry,
	TediSessionModelIdentity,
} from "./session-harness";

/** Stored entry types used by branch projection and append-only compaction. */
export type SessionEntryType = "message" | "compaction" | "branch_summary";

/**
 * Full phase-2 entry view (vs the phase-1 message-only {@link SessionEntryRow}).
 * `compaction` rows store the summary in `content`, the cut boundary in
 * `firstKeptEntryId`, and the pre-compaction token estimate in `tokensBefore`
 * Message rows leave those undefined. `parentId` is the branch link (the prior entry in the same
 * conversation path); phase-1 rows wrote `parent_id = NULL`, so the branch walk
 * falls back to ts-ordering for pre-phase-2 history (see {@link pathToRoot}).
 */
export interface SessionEntry {
	id: string;
	sessionKey: string;
	parentId: string | null;
	type: SessionEntryType;
	role: "user" | "assistant";
	content: string;
	ts: number;
	/** `compaction` only — entry id where retained (non-summarized) history starts. */
	firstKeptEntryId?: string;
	/** `compaction` only — estimated context tokens before this compaction. */
	tokensBefore?: number;
	modelIdentity?: TediSessionModelIdentity;
}

/**
 * Walk a branch from `leafId` back to the root via `parentId`. Returns the path
 * root-first (ts-/append-ascending), the order `projectBranch` and the harness
 * expect.
 *
 * Robust to phase-1 history: rows written before phase-2 have `parentId = null`,
 * so a strict parent walk would stop at the first phase-1 row. When the walked
 * entry has no `parentId` but older same-session entries exist, we fall back to
 * the immediately-earlier entry by `ts` (the implicit linear chain phase-1
 * appended). This makes a mixed phase-1/phase-2 log walk as one contiguous
 * branch without a backfill migration. A missing/dangling `leafId` yields `[]`
 * (best-effort: never throw into a turn; the isolate degrades).
 */
export function pathToRoot<
	T extends Pick<SessionEntry, "id" | "sessionKey" | "parentId" | "ts">,
>(entries: ReadonlyArray<T>, leafId: string): T[] {
	const byId = new Map(entries.map((e) => [e.id, e]));
	const start = byId.get(leafId);
	if (!start) return [];
	// Same-session entries, ts-ascending — the fallback chain for null parentId.
	const sameSession = entries
		.filter((e) => e.sessionKey === start.sessionKey)
		.sort((a, b) => a.ts - b.ts || (a.id < b.id ? -1 : 1));
	const indexById = new Map(sameSession.map((e, i) => [e.id, i]));
	const path: T[] = [];
	const seen = new Set<string>();
	let current: T | undefined = start;
	while (current && !seen.has(current.id)) {
		seen.add(current.id);
		path.push(current);
		if (current.parentId) {
			current = byId.get(current.parentId);
			continue;
		}
		// No explicit parent (phase-1 row) → fall back to the prior ts-neighbour.
		const idx = indexById.get(current.id);
		current = idx != null && idx > 0 ? sameSession[idx - 1] : undefined;
	}
	return path.reverse();
}

/**
 * Small identity for a branch. Entries are append-only and never updated, so
 * their ids determine the branch content. Callers that must detect a changed
 * branch compare this instead of holding or serializing the whole history,
 * which grows for as long as the session lives.
 */
export type SessionBranchFingerprint = {
	entries: number;
	leafId: string | null;
	idsHash: string;
};

export function branchFingerprint(
	branch: ReadonlyArray<Pick<SessionEntry, "id">>,
): SessionBranchFingerprint {
	// FNV-1a over the ids, separated so ["ab","c"] and ["a","bc"] differ.
	let hash = 0x811c9dc5;
	for (const entry of branch) {
		for (let i = 0; i < entry.id.length; i++) {
			hash ^= entry.id.charCodeAt(i);
			hash = Math.imul(hash, 0x01000193);
		}
		hash ^= 0x0a;
		hash = Math.imul(hash, 0x01000193);
	}
	return {
		entries: branch.length,
		leafId: branch.at(-1)?.id ?? null,
		idsHash: (hash >>> 0).toString(16).padStart(8, "0"),
	};
}

/**
 * Read-time non-destructive compaction overlay. Given a branch (root-first), if it
 * contains a `compaction` entry, project: one synthetic summary message
 * (assistant role), then every entry at/after `firstKeptEntryId`, then any
 * entries after the compaction marker itself. Entries before `firstKeptEntryId`
 * are skipped at read time but remain on disk (a fork from an older leaf still
 * sees them — that is what makes this reversible). With no `compaction` entry the
 * branch projects 1:1 (so phase-1 behaviour is exactly preserved).
 *
 * The last compaction entry on the path wins (iterative re-compaction stacks;
 * the newest summary + cut supersedes older ones).
 */
export function projectBranch(
	entries: ReadonlyArray<SessionEntry>,
): TediSessionContextEntry[] {
	let compactionIdx = -1;
	for (let i = entries.length - 1; i >= 0; i -= 1) {
		if (entries[i]!.type === "compaction") {
			compactionIdx = i;
			break;
		}
	}

	const toContext = (e: SessionEntry): TediSessionContextEntry => ({
		role: e.role,
		content: e.content,
		ts: e.ts,
	});

	if (compactionIdx < 0) {
		// No compaction → 1:1 projection of message entries (phase-1 view).
		return entries.filter((e) => e.type === "message").map(toContext);
	}

	const compaction = entries[compactionIdx]!;
	// Stamp the summary just before the first kept entry so the projected stream
	// stays ts-ascending and the summary leads the retained tail — `selectSessionContext`
	// preserves order and `mergeDurableAndCache` keys on the earliest ts, so the
	// summary must sort ahead of `firstKeptEntryId`. (1ms below the cut: ts are epoch
	// millis, so this never collides with a real turn and keeps the boundary monotonic.)
	const firstKept = entries.find(
		(e) => e.id === compaction.firstKeptEntryId && e.type === "message",
	);
	const summaryTs = firstKept ? firstKept.ts - 1 : compaction.ts;

	const out: TediSessionContextEntry[] = [];
	// 1) The synthetic summary message (assistant role), ahead of the kept tail.
	out.push({ role: "assistant", content: compaction.content, ts: summaryTs });

	// 2) Entries from `firstKeptEntryId` (inclusive) up to the compaction marker,
	//    skipping everything before the cut.
	let kept = false;
	for (let i = 0; i < compactionIdx; i += 1) {
		const e = entries[i]!;
		if (e.id === compaction.firstKeptEntryId) kept = true;
		if (kept && e.type === "message") out.push(toContext(e));
	}
	// 3) Everything appended after the compaction marker (the live tail).
	for (let i = compactionIdx + 1; i < entries.length; i += 1) {
		const e = entries[i]!;
		if (e.type === "message") out.push(toContext(e));
	}
	return out;
}

/** Result of {@link findCutPoint}. */
export interface CutPoint {
	/** Entry id of the first retained (non-summarized) entry, or null when there
	 * is nothing to compact (head smaller than the keep budget). */
	firstKeptId: string | null;
	/** Whether the chosen cut had to be snapped off an assistant entry onto an
	 * earlier user boundary (the simplified "never cut mid-tool-pair"). */
	isSplit: boolean;
}

/**
 * Choose the compaction cut: walk back from the tail accumulating estimated
 * tokens until the retained suffix reaches `keepRecentTokens`, then snap the cut
 * to a user-message boundary. The "never cut mid-tool-pair" rule collapses here
 * to "cut on a user entry", because phase-2 entries are only user/assistant
 * messages and a turn always starts with the user message. Snapping onto the
 * user that starts the assistant's turn keeps each kept turn intact.
 *
 * The walk and the snap are the shared `selectRetainIndex` in
 * `@tedix/context-core/compaction-boundary` (the kernel's replay projection runs
 * the same selection over char weights). What is repo-specific and stays here:
 * the token weight unit, filtering to `message` entries, and naming the cut by
 * entry ID rather than array index.
 *
 * Returns `firstKeptId = null` when the whole head fits under the keep budget
 * (nothing worth summarizing) — `compactSession` then no-ops.
 */
export function findCutPoint(
	entries: ReadonlyArray<SessionEntry>,
	keepRecentTokens: number,
): CutPoint {
	const msgs = entries.filter((e) => e.type === "message");
	const selected = selectRetainIndex(
		msgs.map((e) => ({
			role: e.role,
			get weight() {
				return countTokens(e.content);
			},
		})),
		keepRecentTokens,
	);
	if (!selected) return { firstKeptId: null, isSplit: false };
	return {
		firstKeptId: msgs[selected.retainFrom]!.id,
		isSplit: selected.snapped,
	};
}
