// Adapted and modified from Cloudflare OS under Apache-2.0; see THIRD_PARTY_NOTICES.md.
import type { CollabVerifiedIdentity } from "../presence";
import type {
	CanonicalAdoptResult,
	CanonicalStamp,
	CodeChangeRejection,
	CodeChangeSubmitResult,
	OtAuthorityDeps,
	OtPrefetch,
	OtStreamState,
	PreparedAdoption,
	PreparedGrounding,
} from "./authority";
import {
	applyCodeChange,
	type CodeChange,
	type CodeContent,
	diffFiles,
	transformCodeChange,
	validateCodeChangeContent,
	validateCodeChangeSchema,
} from "./code-change";
import { sameDraftContent } from "./draft-equivalence";
import {
	BASE_KEY,
	CANONICAL_KEY,
	type ClientRecord,
	META_KEY,
	rowKey,
	type StoredBase,
	type StoredCanonical,
} from "./ot-stored-rows";
import { foldRows } from "./ot-validation";
import type {
	CodeChangeRow,
	CodeChangeSubmission,
	StreamPosition,
} from "./wire";

/** What `submit` has established before entering the span. Exported for direct span tests. */
export interface PreparedSubmission {
	submission: CodeChangeSubmission;
	author: CollabVerifiedIdentity;
	digest: string;
	recordKey: string;
}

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

// =======================================================================================
// The synchronous spans
//
// Four of them, and the discipline is the same in all four: every async step happens before the
// span is entered, the span re-reads live state and decides, and the decision and the write it
// authorizes are separated by nothing. `applySubmissionSynchronously` is the accept path,
// `seedSynchronously` the base-establishment path, `adoptCanonicalSynchronously` the carry-forward
// path, and `groundCanonicalSynchronously` the commit-grounding path. A guard that sits on the far
// side of an await is not a guard -- see each function's own note for what specifically breaks.

/**
 * The synchronous core of `OtAuthority.submit`: dedupe, resolve, transform, content-validate,
 * apply, append, broadcast — the whole ingestion order from step (b) on.
 *
 * *** There is no `await` in this function, and adding one reintroduces the race. ***
 *
 * A Durable Object serializes and runs each handler to completion, but only between awaits: at an
 * await on non-storage I/O the input gate does not hold, another submission can land, and the state
 * this function read before the await is then a lie it is about to extend the stream from. The
 * function is deliberately not `async`, takes its prefetched inputs as a parameter, and re-reads the
 * live state at the top: if the stream moved under the prefetch it returns `"retry"` and the caller
 * re-prefetches instead of appending against stale content. Every async step — rehydration, the
 * digest, the content prefetch — happens before this function is entered. `authority.test.ts`
 * asserts this function's source contains no `await`; that guard is not decoration.
 *
 * Exported for that test and for direct property tests; production callers go through `submit`.
 */
export function applySubmissionSynchronously(
	state: OtStreamState,
	deps: OtAuthorityDeps,
	prepared: PreparedSubmission,
	prefetched: OtPrefetch,
): CodeChangeSubmitResult | "retry" {
	const { submission, author, digest, recordKey } = prepared;

	// The prefetch's revalidation. Content is the only prefetched input today; a future prefetch
	// (a canonical read, a policy lookup) revalidates here too, or the append below is unsound.
	if (
		prefetched.generation !== state.generation ||
		prefetched.revision !== state.revision
	) {
		return "retry";
	}
	// And the base the content was folded from. Today this cannot disagree once the stamp above
	// matched, because the base moves only in this function, in the same step that bumps `revision`
	// (property 1 in the header of `./authority`) -- which is exactly why the check is here rather than assumed: it is what
	// catches an edit that ever moves the base anywhere else. Applying this submission against a
	// base other than the one it was validated against is silent corruption, not a visible failure.
	if (prefetched.baseRevision !== state.materialized) return "retry";

	// ---- (b) Dedupe by (authenticated user, clientId, seq) --------------------------------
	// first, before anything that can reject the base. An already-accepted retry must get its
	// recorded landing spot back even when its base is no longer resolvable — recognition must
	// never require the base to remain transformable, or a client that retried across a
	// destructive bump would be told to rebuild after its change had in fact been applied.
	const record = state.clients.get(recordKey);
	if (record !== undefined) {
		if (submission.seq === record.seq) {
			if (digest !== record.digest) {
				return reject(
					"sequence",
					"A submission reused a seq with different content; discard local edits and rebuild under a fresh clientId.",
				);
			}
			// A retry of the already-accepted change: acknowledge without re-applying.
			return {
				ok: true,
				duplicate: true,
				generation: record.generation,
				revision: record.revision,
			};
		}
		// Only seq + 1 continues a session. This is what enforces at most one submission in flight
		// per client, server-side: a client that pipelined a second submission before the first was
		// acknowledged has its second rejected, rather than the server assuming it never happens.
		if (submission.seq !== record.seq + 1) {
			return reject(
				"sequence",
				"Out-of-sequence submission; discard local edits and rebuild under a fresh clientId.",
			);
		}
	} else if (submission.seq !== 1) {
		return reject(
			"sequence",
			"Unknown client session with seq > 1; discard local edits and rebuild under a fresh clientId.",
		);
	}

	// ---- (c) Resolve the claimed revision position ----------------------------------------
	// Single generation: anything not resolvable at head is gone. No epoch bridge (see the header of `./authority`).
	if (submission.generation !== state.generation) {
		return reject("stream-gone", STREAM_GONE_MESSAGE);
	}
	if (submission.revision > state.revision) {
		return reject(
			"stream-gone",
			"Submission claims a revision that does not exist yet.",
		);
	}
	// The fail-safe, on the live window only: retired rows cost nothing to fold and are prunable, so
	// they must never refuse an edit. See `MAX_STREAM_ROWS` for when this can fire at all.
	if (state.revision - state.materialized >= MAX_STREAM_ROWS) {
		return reject("capacity", CAPACITY_MESSAGE);
	}
	// Retired rows are included here on purpose: a submission based inside the materialized range
	// still rebases over exactly the rows accepted since it. That is the entire reason retirement is
	// soft (see the header of `./authority`). Only rows pruned past the retention horizon are gone, and this returns
	// null for them -- a clean `stream-gone`, never a mistransform.
	const rows = rowsSinceRevision(state, submission.revision);
	if (rows === null) return reject("stream-gone", STREAM_GONE_MESSAGE);

	// ---- (d) Transform over every row accepted since the claimed revision ------------------
	// Each accepted row is the earlier change (`a`), the submission the later one (`b`), which is
	// the priority convention `transformCodeChange` documents: server order decides.
	let transformed: CodeChange = submission.change;
	for (const row of rows) {
		transformed = transformCodeChange(row.change, transformed).b;
	}

	// ---- (e) Content-validate the transformed change ---------------------------------------
	// Not the submitted one: lengths and boundaries only mean anything against the content the
	// change will actually apply to, which is head, not the client's stale base.
	const content = prefetched.content;
	// Only reachable on a corrupt rehydration whose base and row window do not bridge; the client's
	// correct action is the same as for any unresolvable position, so it gets the same answer.
	if (content === null) return reject("stream-gone", STREAM_GONE_MESSAGE);
	try {
		validateCodeChangeContent(transformed, content);
		deps.validateContent?.(applyCodeChange(content, transformed));
	} catch (error) {
		return reject("malformed", (error as Error).message);
	}

	// ---- (f) Apply, append, broadcast ------------------------------------------------------
	const revision = state.revision + 1;
	// Frozen because this one object is simultaneously the appended stream row, the value handed to
	// `storage.put`, and the value handed to `broadcast` — three aliases of live stream state. The
	// `broadcast` contract says the sink must not throw; freezing means it also cannot renumber a
	// row or restamp its author in memory, which no contract wording would actually prevent. The
	// freeze is shallow and O(1): `change` is a shared subtree, immutable by this stack's convention
	// (see `./code-change`'s type docs), and deep-freezing it would put a walk of the whole change
	// on the accept path for a hazard the convention already covers.
	const row: CodeChangeRow = Object.freeze({
		generation: state.generation,
		revision,
		timestampMs: deps.now(),
		author,
		change: transformed,
		submission: { clientId: submission.clientId, seq: submission.seq },
	});
	// The dedupe record is written in the same synchronous step as the row. Split across an await,
	// a concurrent retry could observe the row without the record and apply the change twice.
	const clientRecord: ClientRecord = {
		seq: submission.seq,
		generation: state.generation,
		revision,
		digest,
	};

	state.revision = revision;
	state.rows.push(row);
	state.clients.set(recordKey, clientRecord);

	void deps.storage.put(rowKey(revision), row);
	void deps.storage.put(META_KEY, {
		generation: state.generation,
		revision,
	} satisfies StreamPosition);
	void deps.storage.put(recordKey, clientRecord);
	deps.broadcast(row);

	// ---- (g) Materialize, retire, prune ----------------------------------------------------
	// in this span, not after it, and that placement is the safety argument rather than an
	// optimization: the base moves in the same indivisible step that appended the row it now
	// includes, so no row can be accepted "during" a materialization -- there is no during. A
	// materialize that awaited anything (re-reading the base, folding from storage) would put an
	// accept inside its own window and lose or double-count that row, which is the same hazard class
	// `seed` already shipped once. It also needs no I/O of its own: the head content is the
	// prefetched content with the change just content-validated against it, so `applyCodeChange`
	// here cannot throw.
	reclaimWindowSynchronously(state, deps, transformed, content);

	return { ok: true, duplicate: false, generation: state.generation, revision };
}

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
function reclaimWindowSynchronously(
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
 *
 * Exported for the structural no-await test and for direct span tests.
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
 * Called from inside `applySubmissionSynchronously`, so the deletes commit atomically with the row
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

const STREAM_GONE_MESSAGE =
	"The room's change stream moved on and this edit cannot be carried across; rebuild from a fresh revision.";

/**
 * The `capacity` refusal, and it is not a user-actionable limit.
 *
 * `MAX_STREAM_ROWS` is only reachable if in-span reclamation regressed, so the copy names a server
 * fault that holds the edits and clears itself (what the client's retry ladder does) rather than
 * telling the user to commit — the one action the surface has already had to disable.
 *
 * And it does not promise delivery: `capacity` implies an unacknowledged submission, so this alert
 * and `UNACKNOWLEDGED_COMMIT_MESSAGE` (in `@/components/canvas-doc-panel`) render at the same time
 * and must agree — there is no offline log (`@/lib/collab-session`), so a disconnect before the
 * acknowledgement loses the edits. See `decisions/ot-authority.md`.
 */
export const CAPACITY_MESSAGE =
	"The room's change window stopped being reclaimed, which is a fault on our side, not something you did. Your edits are kept and resent until the room recovers. If the connection drops first, they are discarded.";

export function reject(
	code: CodeChangeRejection,
	message: string,
): CodeChangeSubmitResult {
	return { ok: false, code, message };
}

/**
 * The synchronous core of `OtAuthority.seed`: decide whether the base may still be written, and
 * write it, with nothing able to land in between.
 *
 * *** There is no `await` in this function, and adding one reintroduces the race. ***
 *
 * The second place in this file where that discipline is load-bearing, for the same reason as
 * `applySubmissionSynchronously`: a Durable Object runs a handler to completion only BETWEEN
 * awaits. `seed` must read storage to learn whether a base already exists, and that read yields. A
 * submission landing inside that window is accepted against the empty base and content-validated
 * against it, so writing the base afterwards installs it underneath an already-accepted row --
 * `content()` becomes a fold over content the server never had, and an `edit`-bearing row throws
 * outright rather than merely diverging. So the read is hoisted into the caller as a prefetch, and
 * everything that decides -- the stream re-check and the put -- lives here.
 *
 * Exported for the structural no-await test and for direct span tests, exactly like the submission
 * span; production callers go through `seed`.
 */
export function seedSynchronously(
	state: OtStreamState,
	deps: OtAuthorityDeps,
	base: CodeContent,
	canonical: CanonicalStamp,
	basePresent: boolean,
): { seeded: boolean } {
	// Re-checked after the caller's read, never only before it. `state` is the live object the
	// submission span mutates, so a submission accepted during that read is visible here -- which
	// is the entire point of re-checking rather than trusting what `seed` saw on entry.
	if (state.rows.length > 0 || state.revision !== 0) return { seeded: false };
	if (basePresent) return { seeded: false };
	// Not awaited, for the reason `OtAuthorityStorage.put` documents: a Durable Object enqueues the
	// write synchronously and its output gate holds the response until the write commits.
	void deps.storage.put(BASE_KEY, {
		generation: state.generation,
		revision: 0,
		files: [...base],
	} satisfies StoredBase);
	// The base and the stamp that says which canonical revision it is are written in the same
	// synchronous step. A base whose grounding is written separately is a base whose meaning
	// depends on state read at a different instant -- the shape of bug this file is built around,
	// and the shape of the commit that overwrote an unseen revision.
	groundSynchronously(state, deps, {
		revision: canonical.revision,
		revisionId: canonical.revisionId,
		atRevision: 0,
	});
	return { seeded: true };
}

/** Write the grounding stamp and mirror it into live state. Synchronous, like every other write here. */
function groundSynchronously(
	state: OtStreamState,
	deps: OtAuthorityDeps,
	canonical: StoredCanonical,
): void {
	state.canonical = canonical;
	void deps.storage.put(CANONICAL_KEY, canonical satisfies StoredCanonical);
}

/**
 * The synchronous core of `OtAuthority.adoptCanonical`: decide whether the room may be carried
 * forward onto a newer canonical revision, and carry it, with nothing able to land in between.
 *
 * *** There is no `await` in this function, and adding one reintroduces the race. ***
 *
 * The decision this span makes is "does the room hold edits an adoption would destroy", and the
 * write it authorizes is a row that destroys exactly those edits. A guard on the far side of an
 * await would decide about a room that has since been typed in.
 *
 * Adoption is one server-authored row, not a base swap. Swapping the stored base under a live
 * stream would move every replica's ground truth with no row to tell them.
 *
 * The three outcomes, in the order they are decided:
 *   1. Not newer — the stamp in force is at or ahead of the offer; nothing happens. This makes
 *      concurrent offers idempotent, and the stamp never moves backwards.
 *   2. BYTE-identical — the room's content already equals the offered revision; the stamp moves
 *      alone, edited or not. This is the path a room takes after committing its own text.
 *   3. Different — an unedited room (its draft still equals its grounding revision, view state
 *      aside: `sameDraftContent`) adopts. An
 *      edited room is refused unless the caller forced it; the surface blocks Commit and offers the
 *      user an explicit, warned replacement.
 *
 * Rationale: `decisions/ot-authority.md` "Adoption is one server-authored row".
 *
 * Exported for the structural no-await test and for direct span tests; production callers go
 * through `adoptCanonical`.
 */
export function adoptCanonicalSynchronously(
	state: OtStreamState,
	deps: OtAuthorityDeps,
	prepared: PreparedAdoption,
	prefetched: OtPrefetch,
): CanonicalAdoptResult | "retry" {
	// The same revalidation the accept span runs, for the same reason: `prefetched.content` is what
	// the difference below is computed against, and the row is appended at the position this stamp
	// names. See `applySubmissionSynchronously`.
	if (
		prefetched.generation !== state.generation ||
		prefetched.revision !== state.revision ||
		prefetched.baseRevision !== state.materialized
	) {
		return "retry";
	}
	const stamp = (): CanonicalStamp => ({
		revision: state.canonical.revision,
		revisionId: state.canonical.revisionId,
	});

	// (1) Not newer. Ordinary repeated offers remain idempotent. Only an
	// explicit recovery of the exact current saved version may discard edits
	// without requiring a newer canonical revision to exist first.
	const restoringCurrent =
		prepared.force &&
		prepared.canonical.revision === state.canonical.revision &&
		prepared.canonical.revisionId === state.canonical.revisionId;
	if (
		prepared.canonical.revision <= state.canonical.revision &&
		!restoringCurrent
	) {
		return { ok: true, effect: "current", canonical: stamp() };
	}
	const content = prefetched.content;
	if (content === null) {
		return {
			ok: false,
			code: "stream-gone",
			message: STREAM_GONE_MESSAGE,
			canonical: stamp(),
		};
	}

	// (2) Byte-identical: the stamp alone, and no row at all.
	const change = diffFiles(content, prepared.files);
	if (change.length === 0) {
		groundSynchronously(state, deps, {
			revision: prepared.canonical.revision,
			revisionId: prepared.canonical.revisionId,
			atRevision: state.revision,
		});
		return { ok: true, effect: "repaired", canonical: stamp() };
	}

	// (3) Different. Edited means the draft says something its saved revision did not: a stream
	// that only moved through undone edits or view state (`sameDraftContent`) still adopts. A
	// grounding position outside the retained window cannot be checked, so it counts as edited.
	const grounded =
		state.revision === state.canonical.atRevision
			? content
			: contentAtRevision(state, prefetched, state.canonical.atRevision);
	const edited = grounded === null || !sameDraftContent(grounded, content);
	if (edited && !prepared.force) {
		return {
			ok: false,
			code: "edited",
			message:
				"The shared draft has unsaved changes this revision would replace; the room was left as it is.",
			canonical: stamp(),
		};
	}
	// Server-built, but validated like anything else that enters the stream: a canonical revision
	// too large for the document's own limits must be refused, not appended and discovered later.
	try {
		validateCodeChangeSchema(change);
		validateCodeChangeContent(change, content);
	} catch (error) {
		return {
			ok: false,
			code: "malformed",
			message: (error as Error).message,
			canonical: stamp(),
		};
	}

	const revision = state.revision + 1;
	// Frozen and aliased three ways, exactly like an accepted submission's row; see the freeze note
	// in `applySubmissionSynchronously`. No `submission` echo: this row is server-authored, so no
	// client has a pending edit to retire on it.
	const row: CodeChangeRow = Object.freeze({
		generation: state.generation,
		revision,
		timestampMs: deps.now(),
		author: prepared.author,
		change,
	});
	state.revision = revision;
	state.rows.push(row);
	void deps.storage.put(rowKey(revision), row);
	void deps.storage.put(META_KEY, {
		generation: state.generation,
		revision,
	} satisfies StreamPosition);
	// In the same step as the row, so the stamp can never name a revision the content does not have.
	groundSynchronously(state, deps, {
		revision: prepared.canonical.revision,
		revisionId: prepared.canonical.revisionId,
		atRevision: revision,
	});
	deps.broadcast(row);
	reclaimWindowSynchronously(state, deps, change, content);

	return { ok: true, effect: "adopted", canonical: stamp() };
}

/**
 * The synchronous core of `OtAuthority.groundCanonical`: decide whether the room may be re-grounded
 * on a canonical revision the caller says it just wrote from a named stream position, and move the
 * stamp, with nothing able to land in between.
 *
 * *** There is no `await` in this function, and adding one reintroduces the race. ***
 *
 * Adoption asks "is the room's content NOW equal to this revision"; grounding asks "was it, at the
 * position the caller committed from". Why this verb exists at all (a room that keeps typing
 * through its own commit wedges permanently under adoption): `decisions/ot-authority.md`.
 *
 * A peer cannot forge one. `prepared` is a client claim, and every part that matters is re-derived
 * here from the stream rather than believed:
 *   - the position is resolved against the live window (`contentAtRevision`); a position the stream
 *     never held, or one pruned past the retention horizon, is refused;
 *   - the content at that position is folded by the server and compared byte for byte with the
 *     files the caller says are canonical revision N.
 * A caller can never move the stamp onto a position whose content it does not also supply, so no
 * peer's unsaved edits can be relabelled as committed.
 *
 * Nothing is ever written to the document — the only write is the grounding stamp, so a refusal and
 * an acceptance both leave the room's text exactly as it was.
 *
 * This span revalidates less than the accept span, and that is not a hole: it reads a historical
 * fact (content at `at.revision` is immutable once the stream passed it — rows are frozen, pruning
 * drops only a prefix the base contains, and a base at a given revision is written at most once).
 * A fold that reached `at.revision` can only become unavailable, which `contentAtRevision` reports
 * as `null`. What does move — `state.generation`, `state.revision`, `state.canonical` — is read
 * here, inside the span, immediately before the put.
 *
 * Exported for the structural no-await test and for direct span tests; production callers go
 * through `groundCanonical`.
 */
export function groundCanonicalSynchronously(
	state: OtStreamState,
	deps: OtAuthorityDeps,
	prepared: PreparedGrounding,
	prefetched: OtPrefetch,
): CanonicalAdoptResult | "retry" {
	// A generation the stream has left behind makes the claimed position meaningless: the same
	// number names a different row. Single-generation today, so this is unreachable in operation and
	// is here for the same reason the accept span's base re-check is.
	if (prefetched.generation !== state.generation) return "retry";
	const stamp = (): CanonicalStamp => ({
		revision: state.canonical.revision,
		revisionId: state.canonical.revisionId,
	});

	// (1) Not newer. Identical to adoption's first branch, and it must stay first: a stamp already
	// at or ahead of the claim is not something a re-delivered commit answer may walk backwards.
	if (prepared.canonical.revision <= state.canonical.revision) {
		return { ok: true, effect: "current", canonical: stamp() };
	}
	if (
		prepared.at.generation !== state.generation ||
		prepared.at.revision > state.revision
	) {
		return {
			ok: false,
			code: "stream-gone",
			message: STREAM_GONE_MESSAGE,
			canonical: stamp(),
		};
	}

	// (2) The check. Fold the stream to the claimed position and compare it with what the caller
	// says that position was. Everything this verb is allowed to do rests on this line.
	const at = contentAtRevision(state, prefetched, prepared.at.revision);
	if (at === null) {
		return {
			ok: false,
			code: "stream-gone",
			message: STREAM_GONE_MESSAGE,
			canonical: stamp(),
		};
	}
	if (diffFiles(at, prepared.files).length > 0) {
		return {
			ok: false,
			code: "edited",
			message:
				"The room's content at the position this commit named is not the revision it claims; the room was left as it is.",
			canonical: stamp(),
		};
	}

	// (3) Move the stamp alone. `atRevision` is the position that was just proven equal to the
	// revision, so a room that has typed since reads as edited relative to it -- which is exactly
	// what it is -- while its commits pin the revision its text actually descends from.
	groundSynchronously(state, deps, {
		revision: prepared.canonical.revision,
		revisionId: prepared.canonical.revisionId,
		atRevision: prepared.at.revision,
	});
	return { ok: true, effect: "repaired", canonical: stamp() };
}

/**
 * The content the stream held at `revision`, folded from the prefetched base.
 *
 * `null` when the window cannot reach that position from the base the prefetch read: the rows
 * between them were pruned, the base is ahead of the position (its rows are retired into it and
 * cannot be un-applied), or the two do not bridge at all. Every one of those is a clean refusal.
 */
function contentAtRevision(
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
