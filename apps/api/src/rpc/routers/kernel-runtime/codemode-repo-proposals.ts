import { findApprovalRule } from "../approval-rule-matcher";
import { type BaseContext, ErrorCodes, createError } from "../../orpc";
import {
	CODEMODE_EXECUTE_WRITE_KIND,
	type CodemodeExecuteWritePayload,
	parseCodemodeExecuteWritePayload,
} from "@tedix/api-contract/schemas/codemode-execute-write";
import { getDurableKernelRuntimeRun } from "@tedix/db/queries/kernel-run-reads";
import { updateKernelRuntimeRunForOrg } from "@tedix/db/queries/kernel-run-updates";
import { type KernelRuntimeRun } from "@tedix/db/queries/kernel-runtime-runs";
import {
	REPO_COMMIT_FINGERPRINT_RE,
	REPO_COMMIT_WRITE_KIND,
	type RepoCommitWritePayload,
	type RepoCommitRevisionExpectation,
	parseRepoCommitRevisionExpectation,
	classifyRepoCommitRisk,
} from "@tedix/api-contract/schemas/repo-commit-write";
import { nonNullRecord, nowIso, offsetIso } from "../kernel/runtime-shared";
import { getApprovalRequestById } from "@tedix/db/queries/approval-reads";
import { createApprovalRequest } from "@tedix/db/queries/approvals/create";
import { resolveApprovalRequest } from "@tedix/db/queries/approvals/resolve";
import {
	decideKernelWriteApproval,
	resolveApprovalTtlHours,
} from "@tedix/api-contract/utils/kernel-write-approval";
import { insertAuditEvent } from "@tedix/db/queries/audit";
import { toJsonRecord } from "@tedix/db/utils/json";
import {
	readOrgGovernancePolicy,
	readSessionWriteAllowlist,
} from "./governance-policy";

export async function proposeCodemodeExecuteImpl(
	context: BaseContext,
	input: {
		tediId: string;
		orgId: string;
		conversationId: string;
		sessionKey: string;
		executionId: string;
		codeHash: string;
		approvalRequestId?: string;
		executionMode?: "session_replay" | "durable_call";
		homeRunId?: string;
		childRunId?: string;
		pendingSeq?: number;
		connector?: string;
		method?: string;
	},
): Promise<{
	approvalRequestId: string;
	status: "approved" | "pending";
}> {
	const policy = await readOrgGovernancePolicy(context, input.orgId);
	let durableHomeRun: KernelRuntimeRun | undefined;
	if (input.executionMode === "durable_call") {
		durableHomeRun = await getDurableKernelRuntimeRun(context.db, {
			id: input.homeRunId ?? "",
			organizationId: input.orgId,
			delegatedTediId: input.tediId,
			childRunId: input.childRunId ?? "",
		});
		if (!durableHomeRun) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Durable Code Mode approval does not match the delegated Home run",
			);
		}
	}
	const payload: CodemodeExecuteWritePayload = {
		kind: CODEMODE_EXECUTE_WRITE_KIND,
		organizationId: input.orgId,
		tediId: input.tediId,
		conversationId: input.conversationId,
		sessionKey: input.sessionKey,
		executionId: input.executionId,
		codeHash: input.codeHash,
		riskTier: "high",
		...(input.executionMode
			? {
					executionMode: input.executionMode,
				}
			: {}),
		...(input.homeRunId
			? {
					homeRunId: input.homeRunId,
				}
			: {}),
		...(input.childRunId
			? {
					childRunId: input.childRunId,
				}
			: {}),
		...(input.pendingSeq !== undefined
			? {
					pendingSeq: input.pendingSeq,
				}
			: {}),
		...(input.connector
			? {
					connector: input.connector,
				}
			: {}),
		...(input.method
			? {
					method: input.method,
				}
			: {}),
	};
	const approvalRequestId = input.approvalRequestId ?? crypto.randomUUID();
	const existingApproval = await getApprovalRequestById(
		context.db,
		approvalRequestId,
	);
	if (existingApproval) {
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
	const createdAt = existingApproval?.createdAt ?? nowIso();
	const ttlHours = resolveApprovalTtlHours(policy);
	if (!existingApproval) {
		await createApprovalRequest(context.db, {
			id: approvalRequestId,
			tediId: input.tediId,
			orgId: input.orgId,
			actionType:
				input.executionMode === "durable_call"
					? "durable_code.call"
					: "home.tool_write",
			description:
				input.executionMode === "durable_call"
					? `Approve ${input.connector}.${input.method} in durable execution ${input.executionId}`
					: `Authorize network-isolated code execution for coding session ${input.sessionKey}`,
			payload: toJsonRecord(payload),
			createdAt,
			expiresAt: offsetIso(createdAt, ttlHours * 60 * 60 * 1000),
		});
	}
	if (
		input.executionMode === "durable_call" &&
		existingApproval?.status !== "approved"
	) {
		const homeRun = durableHomeRun!;
		const metadata = nonNullRecord(homeRun.metadata) ?? {};
		await updateKernelRuntimeRunForOrg(context.db, {
			id: homeRun.id,
			organizationId: input.orgId,
			patch: {
				status: "requires_approval",
				progressLabel: "Approval required",
				progressDetail: `${input.connector}.${input.method} is paused in durable execution ${input.executionId}`,
				latestEventKind: "approval.requested",
				latestEventAt: createdAt,
				completedAt: null,
				updatedAt: createdAt,
				metadata: toJsonRecord({
					...metadata,
					approvalRequestId,
					durableCodeApproval: {
						approvalRequestId,
						executionId: input.executionId,
						childRunId: input.childRunId,
						connector: input.connector,
						method: input.method,
						seq: input.pendingSeq,
						status: "pending",
					},
				}),
			},
		});
	}
	if (!existingApproval)
		await insertAuditEvent(context.db, {
			organizationId: input.orgId,
			actorId: input.tediId,
			actorType: "tedi",
			action: "approval.requested",
			resourceType: "approval_request",
			resourceId: approvalRequestId,
			metadata: {
				source: "kernelRuntime.proposeCodemodeExecute",
				actionType:
					input.executionMode === "durable_call"
						? "durable_code.call"
						: "home.tool_write",
				sessionKey: input.sessionKey,
				executionId: input.executionId,
				riskTier: "high",
				conversationId: input.conversationId,
			},
		});
	return {
		approvalRequestId,
		status: existingApproval?.status === "approved" ? "approved" : "pending",
	};
}

/**
 * Core logic for the proposeRepoCommit proc — exported for unit-testing without
 * the oRPC middleware stack (mirrors the settleHomeToolWriteApproval pattern).
 *
 * Security: NEVER accepts file contents or PATs. riskTier from the caller is
 * IGNORED; it is recomputed server-side from baseRef+branch as defense-in-depth.
 * MCP executor is NEVER called here.
 */

/**
 * Core logic for the proposeRepoCommit proc — exported for unit-testing without
 * the oRPC middleware stack (mirrors the settleHomeToolWriteApproval pattern).
 *
 * Security: NEVER accepts file contents or PATs. riskTier from the caller is
 * IGNORED; it is recomputed server-side from baseRef+branch as defense-in-depth.
 * MCP executor is NEVER called here.
 */
export async function proposeRepoCommitImpl(
	context: BaseContext,
	input: {
		tediId: string;
		orgId: string;
		conversationId: string;
		owner: string;
		repo: string;
		baseRef: string;
		branch: string;
		message: string;
		openPr: boolean;
		prBase?: string | null;
		changeSummary: {
			fileCount: number;
			addedOrModified: string[];
			deleted: string[];
			totalBytes: number;
		};
		/**
		 * Exact content fingerprint of the ordered changeset + push target,
		 * computed by the caller's publish fence. Persisted verbatim onto the
		 * approval: apps/api never sees file contents, so it cannot recompute
		 * this and must not try — the value's whole job is to land the tedi's
		 * propose-time declaration in D1, a store the tedi cannot rewrite.
		 */
		changeFingerprint?: string | null;
		revisionExpectation?: RepoCommitRevisionExpectation | null;
		executionLedgerId: string;
		riskTier: "low" | "high";
	},
): Promise<{
	approvalRequestId: string;
	status: "approved" | "pending";
	autoResolved: boolean;
	decisionReason: string;
}> {
	const recomputedRisk = classifyRepoCommitRisk({
		baseRef: input.baseRef,
		branch: input.branch,
	});
	if (recomputedRisk !== input.riskTier) {
		console.warn("[kernelRuntime] proposeRepoCommit: riskTier mismatch", {
			callerRisk: input.riskTier,
			serverRisk: recomputedRisk,
			owner: input.owner,
			repo: input.repo,
			branch: input.branch,
			baseRef: input.baseRef,
		});
	}
	const riskTier = recomputedRisk;
	const revisionExpectation = parseRepoCommitRevisionExpectation(
		input.revisionExpectation,
	);
	if (!revisionExpectation?.exactTreeValidation)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"A successful exact resulting-tree check is required before proposing publication",
		);
	// Shape-check at the trust boundary, then store verbatim. A malformed value
	// is dropped rather than persisted, because a payload carrying a non-hex
	// fingerprint fails parseRepoCommitWritePayload outright and would make the
	// approval unreadable — i.e. would strand the commit instead of binding it.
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
	const policy = await readOrgGovernancePolicy(context, input.orgId);
	const sessionAllowlist = await readSessionWriteAllowlist(context, {
		organizationId: input.orgId,
		conversationId: input.conversationId,
	});
	let decision = decideKernelWriteApproval({
		policy,
		sessionAllowlist,
		proposal: {
			appSlug: "repo",
			toolName: "repo_commit",
			riskTier,
		},
	});
	// Protected-branch commits always park, even when session/policy would auto-resolve
	// a low-risk commit. The shared decideKernelWriteApproval intentionally lets session
	// grants carry high-risk writes for home_tool_write; we narrow that here for repo commits.
	let effectiveAutoResolve = decision.autoResolve && riskTier !== "high";
	const approvalTitle = `Commit ${input.changeSummary.fileCount} file(s) to ${input.owner}/${input.repo}@${input.branch}`;
	const approvalPreview = `${approvalTitle} (base ${input.baseRef}${revisionExpectation ? ` at ${revisionExpectation.baseSha}; target ${revisionExpectation.targetSha ?? "new branch"}` : ""})${input.openPr ? " + open PR" : ""}`;
	const payload = {
		kind: REPO_COMMIT_WRITE_KIND,
		organizationId: input.orgId,
		tediId: input.tediId,
		conversationId: input.conversationId,
		homeRunId: null,
		owner: input.owner,
		repo: input.repo,
		baseRef: input.baseRef,
		branch: input.branch,
		message: input.message,
		openPr: input.openPr,
		prBase: input.prBase ?? null,
		changeSummary: input.changeSummary,
		changeFingerprint,
		revisionExpectation,
		riskTier,
		executionLedgerId: input.executionLedgerId,
		// Operator-facing approval card metadata. Summary-only; no file contents or
		// credentials. cognitiveRuntime.listApprovals uses title/requestPreview for
		// concise card labels and review semantics.
		appSlug: "repo",
		toolName: "repo_commit",
		title: approvalTitle,
		requestPreview: approvalPreview,
	} satisfies RepoCommitWritePayload & Record<string, unknown>;
	const approvalRequestId = crypto.randomUUID();
	const createdAt = nowIso();
	const ttlHours = resolveApprovalTtlHours(policy);
	const approval = await createApprovalRequest(context.db, {
		id: approvalRequestId,
		tediId: input.tediId,
		orgId: input.orgId,
		actionType: "home.tool_write",
		description: approvalPreview,
		payload: toJsonRecord(payload),
		createdAt,
		expiresAt: offsetIso(createdAt, ttlHours * 60 * 60 * 1000),
	});
	const rule = await findApprovalRule(context.db, approval, input.orgId);
	if (rule) {
		decision = {
			autoResolve: true,
			source: "policy",
			reason: rule.approvalReason,
		};
		effectiveAutoResolve = true;
	}

	await insertAuditEvent(context.db, {
		organizationId: input.orgId,
		actorId: input.tediId,
		actorType: "tedi",
		action: "approval.requested",
		resourceType: "approval_request",
		resourceId: approvalRequestId,
		metadata: {
			source: "kernelRuntime.proposeRepoCommit",
			actionType: "home.tool_write",
			owner: input.owner,
			repo: input.repo,
			branch: input.branch,
			riskTier,
			conversationId: input.conversationId,
		},
	});
	if (effectiveAutoResolve) {
		const resolved = await resolveApprovalRequest(
			context.db,
			approvalRequestId,
			{
				status: "approved",
				resolvedBy: decision.source ?? "policy",
				resolution: decision.reason.slice(0, 200),
			},
		);
		if (!resolved) {
			console.warn(
				"[kernelRuntime] proposeRepoCommit auto-resolve: approval not pending",
				{
					approvalRequestId,
				},
			);
			return {
				approvalRequestId,
				status: "pending",
				autoResolved: false,
				decisionReason: decision.reason,
			};
		}
		await insertAuditEvent(context.db, {
			organizationId: input.orgId,
			actorId: "policy",
			actorType: "service",
			action: "approval.approved",
			resourceType: "approval_request",
			resourceId: approvalRequestId,
			metadata: {
				source: "kernelRuntime.proposeRepoCommit.autoResolve",
				autoResolveSource: decision.source,
				autoResolveReason: decision.reason.slice(0, 200),
				owner: input.owner,
				repo: input.repo,
				branch: input.branch,
			},
		});
	}
	return {
		approvalRequestId,
		status: effectiveAutoResolve ? "approved" : "pending",
		autoResolved: effectiveAutoResolve,
		decisionReason: decision.reason,
	};
}
