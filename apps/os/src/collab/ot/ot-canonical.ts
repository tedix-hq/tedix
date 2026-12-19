// Adapted and modified from Cloudflare OS under Apache-2.0; see THIRD_PARTY_NOTICES.md.
import { type CodeContent, diffFiles } from "./code-change";
import {
	validateCodeChangeContent,
	validateCodeChangeSchema,
} from "./code-change-validation";
import { sameDraftContent } from "./draft-equivalence";
import type {
	CanonicalAdoptResult,
	CanonicalStamp,
	OtAuthorityDeps,
	OtPrefetch,
	OtStreamState,
	PreparedAdoption,
	PreparedGrounding,
} from "./ot-authority-types";
import {
	BASE_KEY,
	CANONICAL_KEY,
	META_KEY,
	rowKey,
	type StoredBase,
	type StoredCanonical,
} from "./ot-stored-rows";
import {
	reclaimWindowSynchronously,
	contentAtRevision,
	STREAM_GONE_MESSAGE,
} from "./ot-stream-window";
import type { CodeChangeRow, StreamPosition } from "./wire";

/**
 * The synchronous core of `OtAuthority.seed`: decide whether the base may still be written, and
 * write it, with nothing able to land in between.
 *
 * *** There is no `await` in this function, and adding one reintroduces the race. ***
 *
 * As with `applySubmissionSynchronously`, a Durable Object runs a handler to completion only
 * between awaits. `seed` must read storage to learn whether a base already exists, and that read yields. A
 * submission landing inside that window is accepted against the empty base and content-validated
 * against it, so writing the base afterwards installs it underneath an already-accepted row --
 * `content()` becomes a fold over content the server never had, and an `edit`-bearing row throws
 * outright rather than merely diverging. So the read is hoisted into the caller as a prefetch, and
 * everything that decides -- the stream re-check and the put -- lives here.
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
	// depends on state read at a different instant -- the shape of bug these spans prevent,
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
