/**
 * The operational-transform representation of uncommitted collaborative edits.
 * Adapted and modified from Cloudflare OS under Apache-2.0; see
 * `THIRD_PARTY_NOTICES.md`.
 *
 * A collab room's uncommitted state is a sequence of `CodeChange`s applied on top of the canonical
 * revision the room was seeded from: every producer -- human
 * keystrokes, a tedi's tool edits, adopting a newer canonical revision -- expresses its change
 * against the room content as of some revision, and the room serializes them into one revisioned
 * stream. A change carries no base content, only "a change relative to revision N", which is what
 * lets it compose with revision-backed storage (the base is always some committed revision plus
 * earlier changes).
 *
 * Priority convention (fixed here, used identically on both sides of the wire): for two changes
 * made concurrently against the same revision, *the change the server ordered earlier comes
 * first* -- its inserts precede the later change's at equal positions. This is exactly ChangeSet's
 * documented transform law: `A.compose(B.map(A))` and `B.compose(A.map(B, true))` produce the same
 * document. `transformCodeChange(a, b)` bakes the pairing in; callers always use the paired result.
 *
 * Tedix scopes a change to exactly one document:
 * `CollabRoom` *is* the document (see `../room.ts`), rooms have independent revision streams, and
 * there is no atomic cross-document commit to represent. So the outer keyed level is dropped and a
 * `CodeChange` is one document's entry list directly. Two consequences worth naming: the outer
 * prototype-shadowing hazards stay out of the wire shape (only paths remain, and
 * they were already list values, never keys), and a change can no longer span documents -- if
 * cross-document atomicity is ever needed, it must be reintroduced as an outer level here rather
 * than by composing two rooms' streams. Multi-file capability *inside* a document is preserved
 * even though today's rooms sync a single file under `COLLAB_DOC_PATH`.
 */

import {
	applyTextChange,
	diffTextChange,
	type TextChange,
	toChangeSet,
} from "./text-change";

// =======================================================================================
// Wire types

/**
 * One file's part of a `CodeChange`. A file's state is a string or absent, and exactly one of the
 * three variants applies:
 * - `{edit}`: transform the existing text (invalid if the file is absent, or if its length doesn't
 *   match the change's before-length);
 * - `{set}`: create the file or wholesale-replace its content -- valid against any state,
 *   including absent;
 * - `{remove}`: delete the file. Valid against any state (deleting an absent file is a no-op),
 *   which keeps `remove` composable and transformable without knowing the base.
 */
export type FileChange =
	| { edit: TextChange }
	| { set: string }
	| { remove: true };

/**
 * One code change against one document: a list of `[path, FileChange]` entries. An empty list is
 * the identity change, and a non-empty list must have no duplicate paths.
 *
 * Plain JSON, treated as immutable everywhere -- functions in this module share subtrees between
 * inputs and outputs rather than copying. Changes produced by this module list entries in sorted
 * path order, but consumers must not require that of received changes (entry order has no meaning;
 * only duplicates are illegal).
 *
 * The entries are deliberately a list rather than a path-keyed object: paths may be any non-empty
 * string, including names that collide with `Object.prototype` members (document content can
 * legitimately contain a file named `__proto__` or `constructor`), and such names must never be
 * object keys on the wire -- Cap'n Web deletes prototype-shadowing keys (and `toJSON`) from every
 * object it deserializes, so a path-keyed map would silently lose those files in RPC transit.
 */
export type CodeChange = [path: string, change: FileChange][];

// =======================================================================================
// Content model

/**
 * One document's file contents: `path -> text`. Functions in this module treat content maps as
 * immutable: `applyCodeChange` returns a new map rather than mutating its input, so callers must
 * never mutate one they passed in.
 */
export type CodeContent = Map<string, string>;

// =======================================================================================
// Internal helpers

// Builds a CodeChange with deterministic entry order (by path). Determinism matters because
// changes are stored and compared.
function makeCodeChange(files: Map<string, FileChange>): CodeChange {
	return [...files.keys()].sort().map((path) => [path, files.get(path)!]);
}

// Pairs up two CodeChanges' file entries: yields (path, a's FileChange | undefined, b's FileChange
// | undefined) over the union of paths.
function* pairedFileChanges(
	a: CodeChange,
	b: CodeChange,
): Generator<[string, FileChange | undefined, FileChange | undefined]> {
	const aFiles = new Map(a);
	const bFiles = new Map(b);
	for (const path of new Set([...aFiles.keys(), ...bFiles.keys()])) {
		yield [path, aFiles.get(path), bFiles.get(path)];
	}
}

// =======================================================================================
// Application

/**
 * Applies `change` to `content`, returning the resulting content. The input is not modified (treat
 * both as immutable). Throws if the change doesn't fit the content (an `edit` of an absent file or
 * of a file whose length doesn't match) -- ingestion paths must have validated the change first,
 * so a throw here indicates a bug.
 */
export function applyCodeChange(
	content: CodeContent,
	change: CodeChange,
): CodeContent {
	const result = new Map(content);
	for (const [path, fileChange] of change) {
		if ("set" in fileChange) {
			result.set(path, fileChange.set);
		} else if ("remove" in fileChange) {
			result.delete(path);
		} else {
			const existing = result.get(path);
			if (existing === undefined) {
				throw new Error(`edit of absent file: ${path}`);
			}
			result.set(path, applyTextChange(existing, fileChange.edit));
		}
	}
	return result;
}

// =======================================================================================
// Composition

/**
 * Composes two sequential changes into one with the same effect: `b` must apply to the content
 * produced by `a`, and `applyCodeChange(c, composeCodeChange(a, b))` equals
 * `applyCodeChange(applyCodeChange(c, a), b)`. Throws on changes that cannot be sequential (an
 * `edit` after a `remove`, or edits whose lengths don't chain) -- like `applyCodeChange`, a throw
 * indicates a bug in the caller, not bad client input.
 *
 * One exception to that throw, verified rather than assumed: a pure-retain edit encodes as an
 * EMPTY ChangeSet, and `@codemirror/state` short-circuits compose/map on an empty operand without
 * checking length. So a wrong-length *identity* edit passes silently here instead of throwing.
 * That is harmless -- an identity edit is a no-op on every replica, so it cannot diverge them --
 * and `validateCodeChangeContent` still rejects it at ingestion, which is the boundary that
 * matters. Do not "fix" this by pre-checking lengths: the throw exists to catch caller bugs, and
 * ingestion is what defends against a peer.
 */
export function composeCodeChange(a: CodeChange, b: CodeChange): CodeChange {
	const files = new Map<string, FileChange>();
	for (const [path, aChange, bChange] of pairedFileChanges(a, b)) {
		files.set(path, composeFileChange(path, aChange, bChange));
	}
	return makeCodeChange(files);
}

function composeFileChange(
	path: string,
	a: FileChange | undefined,
	b: FileChange | undefined,
): FileChange {
	if (a === undefined) return b!;
	if (b === undefined) return a;
	// b is later: its `set` or `remove` wholesale-supersedes whatever a did.
	if ("set" in b || "remove" in b) return b;
	// b is an edit of a's result.
	if ("set" in a) return { set: applyTextChange(a.set, b.edit) };
	if ("remove" in a) {
		throw new Error(`cannot compose edit after remove: ${path}`);
	}
	return { edit: toChangeSet(a.edit).compose(toChangeSet(b.edit)).toJSON() };
}

// =======================================================================================
// Transformation

/**
 * The result of `transformCodeChange(a, b)`: each input change rebased to apply after the other,
 * under the fixed priority pairing. `a` is the original `a` transformed to apply after the
 * original `b`; `b` is the original `b` transformed to apply after the original `a`. Applying
 * either pairing to the same base -- original `a` then this `b`, or original `b` then this `a` --
 * produces identical content.
 */
export interface TransformedCodeChanges {
	/** The earlier change, rebased to apply after the original `b`. Retains its priority. */
	a: CodeChange;

	/** The later change, rebased to apply after the original `a`. */
	b: CodeChange;
}

/**
 * Transforms two concurrent changes (both made against the same content) across each other. `a` is
 * the side the server ordered *earlier*, which fixes the priority convention: at equal positions,
 * `a`'s inserts precede `b`'s.
 *
 * Both sides of the wire use this one function. The room rebases an incoming change over the
 * changes already accepted since the change's claimed revision (each accepted change is `a`, the
 * incoming change is `b`); a client holding unacknowledged local edits rebases them over each
 * incoming broadcast change (the broadcast change is `a` -- the server accepted it first -- and
 * the client updates its display with the transformed `a` while keeping the transformed `b` as its
 * new pending change).
 *
 * Per-path rules (`set` and `remove` behave alike, so these also cover delete-vs-edit and
 * create-vs-create):
 * - edit vs edit: delegated to the text OT core under the documented pairing;
 * - `set`/`remove` vs an opposing `edit`: the `set`/`remove` survives unchanged and the `edit` is
 *   dropped, regardless of order -- its base was wholesale-replaced, so there is nothing
 *   meaningful to rebase it onto;
 * - `set`/`remove` vs `set`/`remove`: last-writer-wins by server order -- `b` survives, `a` is
 *   dropped from the rebased result (it must not clobber `b` when applied after it).
 */
export function transformCodeChange(
	a: CodeChange,
	b: CodeChange,
): TransformedCodeChanges {
	const aFiles = new Map<string, FileChange>();
	const bFiles = new Map<string, FileChange>();
	for (const [path, aChange, bChange] of pairedFileChanges(a, b)) {
		if (aChange === undefined) {
			bFiles.set(path, bChange!);
		} else if (bChange === undefined) {
			aFiles.set(path, aChange);
		} else if ("edit" in aChange && "edit" in bChange) {
			const aSet = toChangeSet(aChange.edit);
			const bSet = toChangeSet(bChange.edit);
			aFiles.set(path, { edit: aSet.map(bSet, true).toJSON() });
			bFiles.set(path, { edit: bSet.map(aSet).toJSON() });
		} else if ("edit" in aChange) {
			// b's set/remove supersedes a's edit.
			bFiles.set(path, bChange);
		} else if ("edit" in bChange) {
			// a's set/remove wholesale-replaced b's base; b's edit is dropped.
			aFiles.set(path, aChange);
		} else {
			// Both set/remove: last-writer-wins by server order.
			bFiles.set(path, bChange);
		}
	}
	return { a: makeCodeChange(aFiles), b: makeCodeChange(bFiles) };
}

// =======================================================================================
// Diffing

/**
 * Computes the change that turns `before` into `after`:
 * `applyCodeChange(before, diffFiles(before, after))` equals `after`. Unchanged files contribute
 * nothing; added files become `set`, removed files `remove`, and changed files an `edit` whose
 * boundaries never split a UTF-16 surrogate pair -- character-level for small differences, coarser
 * for large ones so the work stays bounded (see `diffTextChange`). The result is deterministic
 * (same inputs, same change, same entry order).
 */
export function diffFiles(before: CodeContent, after: CodeContent): CodeChange {
	const files = new Map<string, FileChange>();
	for (const path of new Set([...before.keys(), ...after.keys()])) {
		const beforeText = before.get(path);
		const afterText = after.get(path);
		if (beforeText === afterText) continue;
		if (afterText === undefined) {
			files.set(path, { remove: true });
		} else if (beforeText === undefined) {
			files.set(path, { set: afterText });
		} else {
			files.set(path, { edit: diffTextChange(beforeText, afterText) });
		}
	}
	return makeCodeChange(files);
}

// =======================================================================================
// Inspection

/** The file paths a change touches, in sorted order. Empty for the identity change. */
export function changedPaths(change: CodeChange): string[] {
	return change.map(([path]) => path).sort();
}
