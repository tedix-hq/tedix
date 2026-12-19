// Adapted and modified from Cloudflare OS under Apache-2.0; see THIRD_PARTY_NOTICES.md.
import type { ChangeSet } from "@codemirror/state";
import type { CodeChange, CodeContent, FileChange } from "./code-change";
import {
	hasLoneSurrogate,
	isCodePointBoundary,
	toChangeSet,
} from "./text-change";

/**
 * Trust boundary: changes from clients are validated in two stages, and the stages must stay in
 * this order. `validateCodeChangeSchema` runs *before* any transform -- transformation is
 * structural and must only ever see well-formed changes -- while `validateCodeChangeContent` runs
 * *after* transforming the change to the server's current revision, because lengths and boundaries
 * are only meaningful against the content the change will actually apply to.
 *
 * Both stages take a `CodeChange`, and that parameter type is a precondition rather than a hope:
 * the declared shape is established before they run, by the room's frame decoder at the transport
 * edge and by the compiler for in-process producers (whose changes `diffFiles` can build). So
 * neither stage re-checks that a value is an array, a pair, or a string; they check the invariants
 * a TypeScript type cannot express -- path rules, size caps, integer section lengths, and the one
 * variant rule a first-match union misses (see validateFileChangeSchema).
 *
 * Validation's resource-exhaustion goal is deliberately modest: reject anything the caps rule out
 * in at most one linear pass over input the transport layer already parsed (with cheap early exits
 * where they fall out naturally), and no more. Change producers hold edit rights, and a user who
 * can edit the document can do far worse than burn the room's CPU; the isolate memory limit bounds
 * the blast radius. The size caps exist first for correctness -- composed changes get stored and
 * travel in RPC/WebSocket messages, both of which have hard size limits of their own -- not as a
 * DoS defense, so don't grow this file chasing sub-linear rejection of every hostile shape.
 */

/**
 * Maximum UTF-16 length of a file produced by a change. Room storage chunks large
 * bases and rows; the socket independently bounds their UTF-8 frame size.
 */
export const MAX_FILE_TEXT_LENGTH = 4 * 1024 * 1024;

/**
 * Maximum length, in UTF-16 code units, of a single file path within a change. Enforced only on
 * submitted changes (`validateCodeChangeSchema`), so pre-existing or imported content with a
 * longer path is not itself invalidated -- it just can't be targeted by a new change until this
 * constant is raised. Far above any real document file path.
 */
export const MAX_FILE_PATH_LENGTH = 1024;

/**
 * Maximum total size of one `CodeChange`, measured as a proxy for its serialized size: each file
 * entry costs a fixed overhead plus its path length plus its payload -- a `set`'s content length,
 * or an `edit`'s weighted section count plus its inserted-text length (`remove` costs nothing
 * beyond the overhead). Counting entries and sections, not just inserted text, bounds storage,
 * socket frames, and transform work even for changes made of many payload-free parts (mass
 * removes). Enforced by `validateCodeChangeSchema`.
 */
const MAX_CODE_CHANGE_SIZE = 8 * 1024 * 1024;

// The two module-private weights behind MAX_CODE_CHANGE_SIZE (callers only need the cap itself):
// the fixed per-file-entry share, and each edit section's share -- a section serializes to a few
// bytes of digits and brackets even when it inserts nothing, so it must weigh more than nothing
// but needn't be exact.
const FILE_ENTRY_SIZE_OVERHEAD = 16;
const EDIT_SECTION_SIZE_WEIGHT = 4;

/**
 * Stage 1 of ingestion validation: the invariants a `CodeChange`'s type cannot express, checked
 * *before* any transform (transformation must only ever see schema-valid changes). The declared
 * shape is a precondition -- see the trust boundary note at the top of this module -- so this
 * verifies non-empty, duplicate-free paths; exactly one variant per `FileChange`; that every
 * `edit` parses as a ChangeSet whose sections are non-negative integers that each retain, delete,
 * or insert something (do-nothing padding is rejected) and whose inserted line strings contain no
 * "\n"; and the size caps: `MAX_FILE_TEXT_LENGTH` per produced file, `MAX_FILE_PATH_LENGTH` per
 * path, and `MAX_CODE_CHANGE_SIZE` for the change overall. Throws on the first violation.
 * Content-dependent checks (lengths, boundaries) are stage 2: `validateCodeChangeContent`.
 */
export function validateCodeChangeSchema(change: CodeChange): void {
	// The size cap is enforced as a running budget, not an after-the-fact sum: an edit's section
	// count is pre-checked in O(1) and the budget re-checked as each section's cost accrues, so a
	// hostile change is rejected before its sections are walked -- and in particular before
	// `ChangeSet.fromJSON` materializes a second copy of an oversized edit.
	let remaining = MAX_CODE_CHANGE_SIZE;
	const seen = new Set<string>();
	for (const [path, fileChange] of change) {
		if (path === "") throw new Error("code change file path is empty");
		if (path.length > MAX_FILE_PATH_LENGTH) {
			throw new Error("code change file path is too long");
		}
		if (seen.has(path)) {
			throw new Error(`code change has a duplicate file entry: ${path}`);
		}
		seen.add(path);
		remaining -= FILE_ENTRY_SIZE_OVERHEAD + path.length;
		if (remaining < 0) throw new Error("code change is too large");
		remaining -= validateFileChangeSchema(path, fileChange, remaining);
	}
}

// Validates one FileChange's schema, returning its payload's share of the change size (see
// MAX_CODE_CHANGE_SIZE; always <= budget). Throws "code change is too large" as soon as the
// running cost exceeds `budget`, so an oversized payload is rejected without being fully walked.
function validateFileChangeSchema(
	where: string,
	fileChange: FileChange,
	budget: number,
): number {
	// Exactly one variant. This one is not the transport decoder's to make: a first-match union
	// that tolerates extra properties lets `{set, remove}` reach us. It must not survive --
	// `applyCodeChange` tests `set` before `edit` while `transformCodeChange` tests `edit` first,
	// so a two-variant FileChange would be read differently by two replicas and diverge them.
	const keys = Object.keys(fileChange);
	if (keys.length !== 1 || !["edit", "set", "remove"].includes(keys[0]!)) {
		throw new Error(
			`file change must have exactly one of edit/set/remove: ${where}`,
		);
	}
	if ("set" in fileChange) {
		if (fileChange.set.length > MAX_FILE_TEXT_LENGTH) {
			throw new Error(`file is too large: ${where}`);
		}
		if (fileChange.set.length > budget) {
			throw new Error("code change is too large");
		}
		return fileChange.set.length;
	}
	if ("remove" in fileChange) return 0;
	// ChangeSet.fromJSON is not strict enough on its own -- it accepts negative and non-integer
	// section lengths, sections that neither retain, delete, nor insert (free padding that would
	// evade the size caps), and inserted "line" strings containing "\n" (which desynchronize the
	// resulting document's line metadata from its text) -- so check sections ourselves first;
	// fromJSON then rejects the remaining malformed shapes, on input the budget has bounded.
	// O(1) budget pre-check on the section count alone, before any section is even looked at.
	let cost = fileChange.edit.length * EDIT_SECTION_SIZE_WEIGHT;
	if (cost > budget) throw new Error("code change is too large");
	for (const section of fileChange.edit) {
		if (Array.isArray(section)) {
			const deleted = section[0];
			if (!Number.isSafeInteger(deleted) || deleted < 0) {
				throw new Error(
					`file change edit has an invalid section length: ${where}`,
				);
			}
			// The inserted text's length: the lines' lengths plus the "\n" joining them. The
			// separator count is known before the lines are walked, so a section padded with empty
			// lines is rejected here in O(1) rather than after the walk.
			let insertedHere = section.length >= 2 ? section.length - 2 : 0;
			if (cost + insertedHere > budget) {
				throw new Error("code change is too large");
			}
			for (let i = 1; i < section.length; i++) {
				// A numeric index into `[number, ...string[]]` types as `string | number` because it
				// spans every element; every element past the first is a line.
				const line = section[i] as string;
				if (line.includes("\n")) {
					throw new Error(
						`file change edit inserted line contains a newline: ${where}`,
					);
				}
				insertedHere += line.length;
			}
			if (deleted === 0 && insertedHere === 0) {
				throw new Error(`file change edit has a do-nothing section: ${where}`);
			}
			cost += insertedHere;
			if (cost > budget) throw new Error("code change is too large");
		} else {
			if (!Number.isSafeInteger(section) || section < 0) {
				throw new Error(
					`file change edit has an invalid section length: ${where}`,
				);
			}
			if (section === 0) {
				throw new Error(`file change edit has a do-nothing section: ${where}`);
			}
		}
	}
	let changes: ChangeSet;
	try {
		changes = toChangeSet(fileChange.edit);
	} catch (error) {
		throw new Error(`file change edit is malformed: ${where}: ${error}`, {
			cause: error,
		});
	}
	if (changes.newLength > MAX_FILE_TEXT_LENGTH) {
		throw new Error(`file is too large: ${where}`);
	}
	return cost;
}

/**
 * Stage 2 of ingestion validation: the change against the content it will actually apply to,
 * checked *after* transforming it to the server's current revision (and only on schema-valid
 * changes -- run `validateCodeChangeSchema` first). Verifies each `edit` targets an existing file
 * of exactly the change's before-length, that every change boundary lands on a code-point boundary
 * of that file, and that no inserted or `set` text contains a lone UTF-16 surrogate. The surrogate
 * rules are what keep replicas byte-identical: changes travel as UTF-8 (where a lone surrogate
 * decodes as U+FFFD), so a mid-pair boundary or a lone surrogate would make remote replicas
 * disagree with the sender. Throws on the first violation.
 */
export function validateCodeChangeContent(
	change: CodeChange,
	content: CodeContent,
): void {
	for (const [path, fileChange] of change) {
		if ("set" in fileChange) {
			if (hasLoneSurrogate(fileChange.set)) {
				throw new Error(`file change set contains a lone surrogate: ${path}`);
			}
		} else if ("edit" in fileChange) {
			const text = content.get(path);
			if (text === undefined) throw new Error(`edit of absent file: ${path}`);
			const changes = toChangeSet(fileChange.edit);
			if (changes.length !== text.length) {
				throw new Error(
					`file change edit length mismatch: ${path}: ` +
						`change expects ${changes.length}, file has ${text.length}`,
				);
			}
			changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
				if (
					!isCodePointBoundary(text, fromA) ||
					!isCodePointBoundary(text, toA)
				) {
					throw new Error(`file change edit splits a surrogate pair: ${path}`);
				}
				if (hasLoneSurrogate(inserted.toString())) {
					throw new Error(`file change edit inserts a lone surrogate: ${path}`);
				}
			});
		}
		// `remove` needs no content checks: it is valid against any state.
	}
}
