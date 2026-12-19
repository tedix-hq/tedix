import type { RepoCommitRevisionExpectation } from "@tedix/api-contract/schemas/repo-commit-write";
import { sha256Hex } from "@tedix/worker-kit/crypto";

/** Bump when the canonical fingerprint encoding changes. Declarations recorded
 * under an older version fail closed rather than compare across encodings. */
export const REPO_COMMIT_FENCE_VERSION = "v3";

/**
 * Path-list cap shared with `buildRepoCommitPayload`'s change summary. The
 * approval card carries at most this many paths per list, so the fence can only
 * compare the capped prefix against what it is about to push.
 */
export const REPO_COMMIT_SUMMARY_PATH_CAP = 40;

export interface RepoCommitFenceChange {
	path: string;
	content: string | null;
}

/** Everything about the push that is not file bytes. All of it is fingerprinted. */
export interface RepoCommitFenceTarget {
	owner: string;
	repo: string;
	baseRef: string;
	branch: string;
	message: string;
	openPr: boolean;
	prBase: string | null;
	revisionExpectation?: RepoCommitRevisionExpectation | null;
}

export interface RepoCommitDeclaration {
	version: string;
	/** SHA-256 over the canonical encoding of target + ordered changeset. */
	fingerprint: string;
	fileCount: number;
	totalBytes: number;
	/** Capped path lists, exactly as the approval summary carries them. */
	addedOrModified: string[];
	deleted: string[];
}

/**
 * Build the declaration for a proposed commit.
 *
 * Change ORDER is part of the fingerprint: two writes to the same path commit
 * differently depending on order, so the declaration binds the sequence, not
 * the set.
 */
export async function buildRepoCommitDeclaration(input: {
	target: RepoCommitFenceTarget;
	changes: RepoCommitFenceChange[];
}): Promise<RepoCommitDeclaration> {
	const encoder = new TextEncoder();
	const entries: string[] = [];
	const addedOrModified: string[] = [];
	const deleted: string[] = [];
	let totalBytes = 0;

	for (const change of input.changes) {
		if (change.content === null) {
			deleted.push(change.path);
			entries.push(JSON.stringify(["D", change.path]));
			continue;
		}
		const byteLength = encoder.encode(change.content).byteLength;
		totalBytes += byteLength;
		addedOrModified.push(change.path);
		entries.push(
			JSON.stringify([
				"M",
				change.path,
				byteLength,
				await sha256Hex(change.content),
			]),
		);
	}

	const canonical = [
		REPO_COMMIT_FENCE_VERSION,
		JSON.stringify([
			input.target.owner,
			input.target.repo,
			input.target.baseRef,
			input.target.branch,
			input.target.message,
			input.target.openPr,
			input.target.prBase,
			input.target.revisionExpectation?.baseSha ?? null,
			input.target.revisionExpectation?.targetSha ?? null,
			input.target.revisionExpectation?.exactTreeValidation ?? null,
		]),
		String(entries.length),
		...entries,
	].join("\n");

	return {
		version: REPO_COMMIT_FENCE_VERSION,
		fingerprint: await sha256Hex(canonical),
		fileCount: input.changes.length,
		totalBytes,
		addedOrModified: addedOrModified.slice(0, REPO_COMMIT_SUMMARY_PATH_CAP),
		deleted: deleted.slice(0, REPO_COMMIT_SUMMARY_PATH_CAP),
	};
}

/** Parse a stored declaration. Returns null for anything malformed — the caller
 * must treat that as undeclared, never as "no constraint". */
export function parseRepoCommitDeclaration(
	json: string | null | undefined,
): RepoCommitDeclaration | null {
	if (typeof json !== "string" || json.length === 0) return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(json);
	} catch {
		return null;
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
		return null;
	const d = parsed as Record<string, unknown>;
	if (typeof d.version !== "string" || d.version.length === 0) return null;
	if (
		typeof d.fingerprint !== "string" ||
		!/^[0-9a-f]{64}$/.test(d.fingerprint)
	)
		return null;
	if (typeof d.fileCount !== "number" || typeof d.totalBytes !== "number")
		return null;
	if (!Array.isArray(d.addedOrModified) || !Array.isArray(d.deleted))
		return null;
	if (!d.addedOrModified.every((v) => typeof v === "string")) return null;
	if (!d.deleted.every((v) => typeof v === "string")) return null;
	return {
		version: d.version,
		fingerprint: d.fingerprint,
		fileCount: d.fileCount,
		totalBytes: d.totalBytes,
		addedOrModified: d.addedOrModified as string[],
		deleted: d.deleted as string[],
	};
}

/** Parse the ordered changeset out of a ledger row's `changesJson`. */
export function parseRepoCommitLedgerChanges(
	changesJson: string,
): RepoCommitFenceChange[] | null {
	let parsed: unknown;
	try {
		parsed = JSON.parse(changesJson);
	} catch {
		return null;
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
		return null;
	const changes = (parsed as Record<string, unknown>).changes;
	if (!Array.isArray(changes)) return null;
	const out: RepoCommitFenceChange[] = [];
	for (const entry of changes) {
		if (!entry || typeof entry !== "object" || Array.isArray(entry))
			return null;
		const c = entry as Record<string, unknown>;
		if (typeof c.path !== "string" || c.path.length === 0) return null;
		if (c.content !== null && typeof c.content !== "string") return null;
		out.push({ path: c.path, content: c.content as string | null });
	}
	return out;
}
