// Adapted and modified from Cloudflare OS under Apache-2.0; see THIRD_PARTY_NOTICES.md.
import type { CollabVerifiedIdentity } from "../presence";
import {
	applyCodeChange,
	type CodeChange,
	transformCodeChange,
} from "./code-change";
import { validateCodeChangeContent } from "./code-change-validation";
import type {
	CodeChangeRejection,
	CodeChangeSubmitResult,
	OtAuthorityDeps,
	OtPrefetch,
	OtStreamState,
} from "./ot-authority-types";
import { type ClientRecord, META_KEY, rowKey } from "./ot-stored-rows";
import {
	MAX_STREAM_ROWS,
	reclaimWindowSynchronously,
	rowsSinceRevision,
	STREAM_GONE_MESSAGE,
} from "./ot-stream-window";
import type {
	CodeChangeRow,
	CodeChangeSubmission,
	StreamPosition,
} from "./wire";

/** What `submit` has established before entering the span. */
export interface PreparedSubmission {
	submission: CodeChangeSubmission;
	author: CollabVerifiedIdentity;
	digest: string;
	recordKey: string;
}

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
 * digest, the content prefetch — happens before this function is entered.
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
	// The materialized base only moves in a span that appends a row, so a matching revision also
	// implies a matching base today. Check the base explicitly to catch any future move outside
	// those spans: accepting against a different base could silently corrupt content.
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
 * The `capacity` refusal, and it is not a user-actionable limit.
 *
 * `MAX_STREAM_ROWS` is only reachable if in-span reclamation regressed, so the copy names a server
 * fault that holds the edits and clears itself (what the client's retry ladder does) rather than
 * telling the user to commit — the one action the surface has already had to disable.
 *
 * And it does not promise delivery: `capacity` implies an unacknowledged submission, so this alert
 * and `UNACKNOWLEDGED_COMMIT_MESSAGE` (in `@/components/canvas-doc-commit`) render at the same time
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
