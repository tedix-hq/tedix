// Adapted and modified from Cloudflare OS under Apache-2.0; see THIRD_PARTY_NOTICES.md.
import {
	applyCodeChange,
	type CodeChange,
	type CodeContent,
} from "./code-change";
import type {
	OtAuthorityDeps,
	OtPrefetch,
	OtStreamState,
} from "./ot-authority-types";
import { BASE_KEY, rowKey, type StoredBase } from "./ot-stored-rows";
import { foldRows } from "./ot-validation";
import type { CodeChangeRow } from "./wire";

/**
 * How many live (unmaterialized) rows the window may hold before submissions are refused.
 *
 * Unreachable in normal operation: the live window is capped at `MATERIALIZE_THRESHOLD_ROWS` by
 * construction, because materialization runs in the same synchronous step as the accept that
 * crosses the threshold and can neither fail nor be deferred. This is a fail-safe against a
 * regression in this file (a materialization made conditional, deferred to an alarm, or allowed to
 * throw), not a product limit. See `decisions/ot-authority.md`.
 */
export const MAX_STREAM_ROWS = 4096;

/**
 * Materialize once the live window reaches this many rows.
 *
 * Upstream's number (`CHAT_CHANGE_MATERIALIZE_THRESHOLD`), kept after checking it against Tedix's
 * own costs rather than copied. Two costs pull in opposite directions. An accept folds the live
 * window (`applyCodeChange` per row) on top of the base, so the per-accept cost is O(live rows) and
 * wants this small. A materialization rewrites the base, which is the whole document, so its
 * amortized cost is O(document) / threshold per accept and wants this large: at 128 and a 64 KiB
 * document that is ~0.5 KiB of base rewrite per accept, which is noise beside the row write itself;
 * at 8 it would be 8 KiB per accept, a real tax on every keystroke batch. 128 sits in the flat part
 * of both curves. It also bounds a reconnecting client's replay to a sensible size, since
 * `rowsSince` serves retired rows too (see the header of `./authority`).
 */
export const MATERIALIZE_THRESHOLD_ROWS = 128;

/**
 * Materialize early once the live window's changes total this much payload, measured in UTF-16 code
 * units of their JSON.
 *
 * Deliberately not upstream's job for this number. `CHAT_CHANGE_MESSAGE_BUDGET` exists because
 * upstream materializes into a *message* whose body is the rows' composed change, and a composition
 * of many rows can exceed what one record may hold — so the budget chunks the batch. Nothing here
 * stores a composed change: the base is the resulting content, and room storage chunks both bases
 * and rows independently. The budget is the second trigger, because the costs materialization
 * removes are byte-driven, not row-driven: a single `{set}` of a 512 KiB file is one row and half
 * this budget, and three of them would make every subsequent accept copy 1.5 MiB of string data
 * through the fold long before the row count noticed. Same magnitude as upstream (1 Mi units ≈
 * 1 MiB for the ASCII-dominant source and structured text these documents hold), for the same
 * reason: it is the scale at which per-accept copying stops being free.
 */
export const MATERIALIZE_BUDGET_UNITS = 1024 * 1024;

/**
 * How long a retired row is kept as a pure transform window before it may be pruned.
 *
 * Five minutes is the tolerance a client gets for being disconnected, and under OT a client whose base aged out
 * must discard its local edits and rebuild from a fresh seed. Reconnect ladders, bfcache freezes
 * and middlebox flaps routinely cost a minute or two. Near-free: retired rows are already written,
 * excluded from the content fold, and pruning is lazy. `MAX_RETAINED_ROWS` is the backstop.
 * Rationale: `decisions/ot-authority.md`.
 */
export const RETIRED_ROW_TTL_MS = 5 * 60_000;

/**
 * Hard ceiling on the retained window (retired rows included), enforced ahead of the TTL.
 *
 * The TTL alone bounds the window by time, which under sustained load is not a bound on size: a
 * hot room accepting ten rows a second retains three thousand of them. This caps the retained
 * history and shortens the effective horizon exactly when the room is moving fast enough that a
 * five-minute-stale client's base is hopeless anyway. Live rows are never pruned whatever this
 * says, so the floor is `MATERIALIZE_THRESHOLD_ROWS` and this can never refuse an edit — it trades
 * transform horizon for storage, never availability.
 */
const MAX_RETAINED_ROWS = 2048;

/**
 * Step (g) for every path that appends a row: materialize once the window has grown enough, then
 * prune what has outlived the retention horizon.
 *
 * *** There is no `await` in this function, and adding one reintroduces the race. ***
 *
 * `contentBefore` is the content the row's `change` was validated against, so
 * `applyCodeChange(contentBefore, change)` is head — computed here, and only when a materialization
 * actually runs, so a non-materializing accept pays nothing. Shared by the accept span and the
 * adoption span so the two can never drift on when the base moves.
 */
export function reclaimWindowSynchronously(
	state: OtStreamState,
	deps: OtAuthorityDeps,
	change: CodeChange,
	contentBefore: CodeContent,
): void {
	state.liveChangeUnits += JSON.stringify(change).length;
	if (
		state.revision - state.materialized >= MATERIALIZE_THRESHOLD_ROWS ||
		state.liveChangeUnits >= MATERIALIZE_BUDGET_UNITS
	) {
		materializeSynchronously(
			state,
			deps,
			applyCodeChange(contentBefore, change),
		);
	}
	// Every accept, not only a materializing one, so the retention horizon is a real horizon rather
	// than something that only advances in 128-row jumps. It is O(1) when there is nothing to drop.
	pruneRetiredRows(state, deps);
}

/**
 * Move the base forward to `contentAtHead`, retiring every row through `state.revision`.
 *
 * *** There is no `await` in this function, and adding one reintroduces the race. ***
 *
 * The span with the sharpest failure mode. It is only ever reached through
 * `reclaimWindowSynchronously`, from inside a span (`applySubmissionSynchronously` or
 * `adoptCanonicalSynchronously`) whose caller has already revalidated that `contentAtHead`
 * describes `state.revision`; an await here would break that between the fold and the write,
 * installing a base that omits or double-counts a row that landed meanwhile. Retirement
 * is the watermark move alone -- the rows are left exactly where they are, which is what keeps them
 * available to transform against (see the header of `./authority`).
 */
function materializeSynchronously(
	state: OtStreamState,
	deps: OtAuthorityDeps,
	contentAtHead: CodeContent,
): void {
	void deps.storage.put(BASE_KEY, {
		generation: state.generation,
		revision: state.revision,
		files: [...contentAtHead],
	} satisfies StoredBase);
	state.materialized = state.revision;
	state.liveChangeUnits = 0;
}

/**
 * Hard-delete retired rows that have outlived the retention horizon, oldest first.
 *
 * *** There is no `await` in this function, and adding one reintroduces the race. ***
 *
 * Called from the append spans, so the deletes commit atomically with the row
 * that triggered them; an await would let a submission be admitted against a window this function
 * is midway through dismantling.
 *
 * A contiguous prefix only — this keeps the window gapless by construction, so the window invariant
 * on `OtStreamState` holds unconditionally and the transform window stays a slice. Dropping a row
 * out of the middle would leave a hole every earlier position must then be rejected for.
 *
 * A live row is never dropped, whatever `MAX_RETAINED_ROWS` says: the base does not contain it, so
 * deleting it would delete content. That is why the loop breaks on the watermark before it
 * considers age at all.
 */
function pruneRetiredRows(state: OtStreamState, deps: OtAuthorityDeps): void {
	const cutoff = deps.now() - RETIRED_ROW_TTL_MS;
	let dropped = 0;
	while (dropped < state.rows.length) {
		const row = state.rows[dropped]!;
		if (row.revision > state.materialized) break;
		const overRetained = state.rows.length - dropped > MAX_RETAINED_ROWS;
		if (!overRetained && row.timestampMs > cutoff) break;
		dropped += 1;
	}
	if (dropped === 0) return;
	for (let index = 0; index < dropped; index += 1) {
		void deps.storage.delete(rowKey(state.rows[index]!.revision));
	}
	state.rows = state.rows.slice(dropped);
	state.windowBase += dropped;
}

export const STREAM_GONE_MESSAGE =
	"The room's change stream moved on and this edit cannot be carried across; rebuild from a fresh revision.";

/**
 * The content the stream held at `revision`, folded from the prefetched base.
 *
 * `null` when the window cannot reach that position from the base the prefetch read: the rows
 * between them were pruned, the base is ahead of the position (its rows are retired into it and
 * cannot be un-applied), or the two do not bridge at all. Every one of those is a clean refusal.
 */
export function contentAtRevision(
	state: OtStreamState,
	prefetched: OtPrefetch,
	revision: number,
): CodeContent | null {
	if (prefetched.content === null) return null;
	if (revision === prefetched.revision) return prefetched.content;
	if (revision < prefetched.baseRevision) return null;
	const rows = rowsSinceRevision(state, prefetched.baseRevision);
	if (rows === null) return null;
	const upTo = rows.filter((row) => row.revision <= revision);
	if (upTo.length !== revision - prefetched.baseRevision) return null;
	return foldRows(new Map(prefetched.baseFiles), upTo);
}

/**
 * The transform window: rows after `afterRevision` through head, in revision order, retired rows
 * included. A submission based at `afterRevision` rebases over exactly these.
 *
 * `null` when the window cannot serve the position: before the retained window (pruned past the
 * retention horizon), after head, or — only on a corrupt rehydration — across a gap. The caller
 * turns that into a rejection, never a mistransform.
 */
export function rowsSinceRevision(
	state: OtStreamState,
	afterRevision: number,
): CodeChangeRow[] | null {
	if (afterRevision < state.windowBase || afterRevision > state.revision) {
		return null;
	}
	const rows = state.rows.slice(afterRevision - state.windowBase);
	if (rows.length !== state.revision - afterRevision) return null;
	for (let index = 0; index < rows.length; index += 1) {
		if (rows[index]!.revision !== afterRevision + index + 1) return null;
	}
	return rows;
}
