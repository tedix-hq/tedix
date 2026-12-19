import {
	parseRepoCommitWritePayload,
	parseRepoCommitRevisionExpectation,
} from "@tedix/api-contract/schemas/repo-commit-write";
import {
	buildRepoCommitDeclaration,
	parseRepoCommitDeclaration,
	parseRepoCommitLedgerChanges,
	REPO_COMMIT_FENCE_VERSION,
	type RepoCommitDeclaration,
	type RepoCommitFenceTarget,
} from "./repo-commit-declaration";
import {
	REPO_COMMIT_FENCE_DENIAL_REASONS,
	type RepoCommitFenceDenial,
	type RepoCommitFenceDenialCode,
} from "./repo-commit-fence-denial";
import { repoSnapshotManifest } from "./repo-commit-snapshot";

interface ApprovedRepoCommitAction {
	executionLedgerId: string;
	target: RepoCommitFenceTarget;
	changeSummary: {
		fileCount: number;
		addedOrModified: string[];
		deleted: string[];
		totalBytes: number;
	};
	/** Older approvals may parse without a fingerprint; publishing requires one. */
	fingerprint: string | null;
}

/** Parse the operator approval payload into the action it authorizes.
 * Returns null when the payload is absent, malformed, or not a repo commit. */
function parseApprovedRepoCommitAction(
	payloadJson: string | null | undefined,
): ApprovedRepoCommitAction | null {
	if (typeof payloadJson !== "string" || payloadJson.length === 0) return null;
	let raw: unknown;
	try {
		raw = JSON.parse(payloadJson);
	} catch {
		return null;
	}
	const payload = parseRepoCommitWritePayload(raw);
	if (!payload) return null;
	return {
		executionLedgerId: payload.executionLedgerId,
		target: {
			owner: payload.owner,
			repo: payload.repo,
			baseRef: payload.baseRef,
			branch: payload.branch,
			message: payload.message,
			openPr: payload.openPr,
			prBase: payload.prBase,
			revisionExpectation: payload.revisionExpectation,
		},
		changeSummary: payload.changeSummary,
		fingerprint: payload.changeFingerprint,
	};
}

export type RepoCommitFenceVerdict =
	| { authorized: true; declaration: RepoCommitDeclaration }
	| ({ authorized: false } & RepoCommitFenceDenial);

function deny(code: RepoCommitFenceDenialCode): RepoCommitFenceVerdict {
	return {
		authorized: false,
		code,
		reason: REPO_COMMIT_FENCE_DENIAL_REASONS[code],
	};
}

function sameStringList(a: string[], b: string[]): boolean {
	return a.length === b.length && a.every((value, index) => value === b[index]);
}

function sameTarget(
	a: RepoCommitFenceTarget,
	b: RepoCommitFenceTarget,
): boolean {
	return (
		a.owner === b.owner &&
		a.repo === b.repo &&
		a.baseRef === b.baseRef &&
		a.branch === b.branch &&
		a.message === b.message &&
		a.openPr === b.openPr &&
		a.revisionExpectation?.baseSha === b.revisionExpectation?.baseSha &&
		a.revisionExpectation?.targetSha === b.revisionExpectation?.targetSha &&
		JSON.stringify(a.revisionExpectation?.exactTreeValidation) ===
			JSON.stringify(b.revisionExpectation?.exactTreeValidation) &&
		(a.prBase ?? null) === (b.prBase ?? null)
	);
}

/**
 * Authorize one publish only when the actual target and ordered changeset
 * match both the write-once declaration and the operator's approval.
 *
 * `approvalPayloadJson` is the payload column of the operator approval row,
 * re-read from D1 at publish time rather than carried from the poll, so the
 * check runs against the authority as it stands when the bytes move.
 */
export async function authorizeRepoCommitPublish(input: {
	ledgerId: string;
	approvalRequestId: string | null;
	approvalPayloadJson: string | null;
	declarationJson: string | null;
	target: RepoCommitFenceTarget;
	changesJson: string;
}): Promise<RepoCommitFenceVerdict> {
	const changes = parseRepoCommitLedgerChanges(input.changesJson);
	if (!changes) return deny("fence_unverifiable");

	const declaration = parseRepoCommitDeclaration(input.declarationJson);
	if (!declaration) return deny("fence_undeclared");
	if (declaration.version !== REPO_COMMIT_FENCE_VERSION)
		return deny("fence_version_mismatch");
	if (
		!parseRepoCommitRevisionExpectation(input.target.revisionExpectation)
			?.exactTreeValidation
	)
		return deny("fence_revision_missing");
	try {
		const manifest = await repoSnapshotManifest({
			owner: input.target.owner,
			repo: input.target.repo,
			baseSha: input.target.revisionExpectation!.baseSha,
			changes,
		});
		if (
			manifest.orderedChangesDigest !==
			input.target.revisionExpectation!.exactTreeValidation!
				.orderedChangesDigest
		)
			return deny("fence_content_mismatch");
	} catch {
		return deny("fence_unverifiable");
	}

	if (!input.approvalRequestId) return deny("fence_approval_missing");
	const approved = parseApprovedRepoCommitAction(input.approvalPayloadJson);
	if (!approved || !approved.fingerprint)
		return deny("fence_approval_unreadable");
	if (approved.executionLedgerId !== input.ledgerId)
		return deny("fence_ledger_mismatch");
	if (!sameTarget(approved.target, input.target))
		return deny("fence_target_mismatch");

	// Recompute over the bytes actually about to be pushed, against the target
	// actually about to be used.
	const actual = await buildRepoCommitDeclaration({
		target: input.target,
		changes,
	});
	if (actual.fingerprint !== declaration.fingerprint)
		return deny("fence_content_mismatch");

	// Independent cross-check against the operator-visible approval summary: the
	// declaration lives in the same DO store as the changeset, the approval does
	// not.
	if (
		approved.changeSummary.fileCount !== actual.fileCount ||
		approved.changeSummary.totalBytes !== actual.totalBytes ||
		!sameStringList(
			approved.changeSummary.addedOrModified,
			actual.addedOrModified,
		) ||
		!sameStringList(approved.changeSummary.deleted, actual.deleted)
	) {
		return deny("fence_content_mismatch");
	}

	if (approved.fingerprint && approved.fingerprint !== actual.fingerprint)
		return deny("fence_content_mismatch");

	return { authorized: true, declaration: actual };
}
