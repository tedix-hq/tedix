import { ErrorCodes, createError } from "../../orpc";
import {
	type CodemodeExecuteWritePayload,
	parseCodemodeExecuteWritePayload,
} from "@tedix/api-contract/schemas/codemode-execute-write";
import {
	REPO_COMMIT_FINGERPRINT_RE,
	type RepoCommitWritePayload,
	classifyRepoCommitRisk,
	parseRepoCommitRevisionExpectation,
} from "@tedix/api-contract/schemas/repo-commit-write";
import type { TediApprovalRequest } from "@tedix/db/schema/approvals";

export function validateCodemodeApprovalReplay(
	existingApproval: Pick<
		TediApprovalRequest,
		"payload" | "tediId" | "orgId" | "status"
	>,
	input: { orgId: string } & Pick<
		CodemodeExecuteWritePayload,
		"tediId" | "executionId" | "codeHash"
	>,
) {
	const existingPayload = parseCodemodeExecuteWritePayload(
		existingApproval.payload,
	);
	if (
		existingApproval.tediId !== input.tediId ||
		existingApproval.orgId !== input.orgId ||
		existingPayload?.executionId !== input.executionId ||
		existingPayload?.codeHash !== input.codeHash
	) {
		throw createError(
			ErrorCodes.CONFLICT,
			"Approval request id is already bound to another durable execution",
		);
	}
	if (
		existingApproval.status !== "pending" &&
		existingApproval.status !== "approved"
	) {
		throw createError(
			ErrorCodes.CONFLICT,
			`Durable execution approval is already "${existingApproval.status}"`,
		);
	}
}

export function validateRepoCommitProposal(
	input: Pick<
		RepoCommitWritePayload,
		"owner" | "repo" | "baseRef" | "branch" | "executionLedgerId" | "riskTier"
	> &
		Partial<
			Pick<RepoCommitWritePayload, "changeFingerprint" | "revisionExpectation">
		>,
) {
	const riskTier = classifyRepoCommitRisk({
		baseRef: input.baseRef,
		branch: input.branch,
	});
	if (riskTier !== input.riskTier) {
		console.warn("[kernelRuntime] proposeRepoCommit: riskTier mismatch", {
			callerRisk: input.riskTier,
			serverRisk: riskTier,
			owner: input.owner,
			repo: input.repo,
			branch: input.branch,
			baseRef: input.baseRef,
		});
	}
	const revisionExpectation = parseRepoCommitRevisionExpectation(
		input.revisionExpectation,
	);
	if (!revisionExpectation?.exactTreeValidation)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"A successful exact resulting-tree check is required before proposing publication",
		);
	// A malformed fingerprint would make the approval payload unreadable.
	const changeFingerprint =
		typeof input.changeFingerprint === "string" &&
		REPO_COMMIT_FINGERPRINT_RE.test(input.changeFingerprint)
			? input.changeFingerprint
			: null;
	if (input.changeFingerprint != null && changeFingerprint === null) {
		console.warn("[kernelRuntime] proposeRepoCommit: malformed fingerprint", {
			owner: input.owner,
			repo: input.repo,
			executionLedgerId: input.executionLedgerId,
		});
	}
	return { riskTier, revisionExpectation, changeFingerprint };
}
