import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import * as z from "zod";
import { RepoCommitExactTreeValidationSchema } from "../schemas/repo-commit-write";

export const kernelRuntimeWriteApprovalsContract = {
	proposeRepoCommit: oc
		.route({
			method: "POST",
			path: "/repo-commit/propose",
			summary: "Gate a repo_commit through the write-approval latch",
			description:
				"Called by the tedi DO (service binding only) before executing a git commit. Recomputes the risk tier server-side and either auto-resolves the approval row (low-risk trusted tool) or parks it pending human review. The MCP executor is NEVER called here — execution happens in the DO after the status reaches 'approved'.",
			mcp: { retired: true, audience: "service", hidden: true },
		})
		.input(
			z.object({
				tediId: z.string(),
				orgId: z.string(),
				conversationId: z.string(),
				owner: z.string(),
				repo: z.string(),
				baseRef: z.string(),
				revisionExpectation: z
					.object({
						baseSha: z.string().regex(/^[a-f0-9]{40}$/),
						exactTreeValidation: RepoCommitExactTreeValidationSchema.optional(),
						targetSha: z
							.string()
							.regex(/^[a-f0-9]{40}$/)
							.nullable(),
					})
					.strict()
					.nullish(),
				branch: z.string(),
				message: z.string(),
				openPr: z.boolean(),
				prBase: z.string().nullable().optional(),
				changeSummary: z.object({
					fileCount: z.number(),
					addedOrModified: z.array(z.string()),
					deleted: z.array(z.string()),
					totalBytes: z.number(),
				}),
				/**
				 * Exact content fingerprint of the ordered changeset + push
				 * target, computed once by the caller's publish fence and
				 * persisted onto the approval so the fence has an
				 * operator-approved anchor outside the tedi's own store.
				 * Optional only for deploy skew with a runtime that predates
				 * it; a present value must be a lowercase 64-hex SHA-256.
				 */
				changeFingerprint: z
					.string()
					.regex(/^[0-9a-f]{64}$/)
					.nullish(),
				executionLedgerId: z.string(),
				riskTier: z.enum(["low", "high"]),
			}),
		)
		.output(
			z.object({
				approvalRequestId: z.string(),
				status: z.enum(["approved", "pending"]),
				autoResolved: z.boolean(),
				decisionReason: z.string(),
			}),
		),

	proposeCodemodeExecute: oc
		.route({
			method: "POST",
			path: "/codemode-execute/propose",
			summary:
				"Gate a codemode `execute` session through the write-approval latch",
			description:
				"Called by the tedi DO (service binding only) when a network-isolated `execute` call is attempted in a coding session that is not pre-authorized. Arbitrary model JS over the durable workspace is always HIGH risk, so this always parks a human approval card (never auto-resolves). On approval the DO authorizes the whole session and the model re-issues `execute`, which then runs inline — the parked code is never re-run server-side.",
			mcp: { retired: true, audience: "service", hidden: true },
		})
		.input(
			z.object({
				tediId: z.string(),
				orgId: z.string(),
				conversationId: z.string(),
				sessionKey: z.string(),
				executionId: z.string(),
				codeHash: z.string(),
				approvalRequestId: z.string().optional(),
				executionMode: z.enum(["session_replay", "durable_call"]).optional(),
				homeRunId: z.string().optional(),
				childRunId: z.string().optional(),
				pendingSeq: z.number().int().min(0).optional(),
				connector: z.string().optional(),
				method: z.string().optional(),
			}),
		)
		.output(
			z.object({
				approvalRequestId: z.string(),
				status: z.enum(["approved", "pending"]),
			}),
		),

	getRepoCommitApprovalStatus: oc
		.route({
			method: "GET",
			path: "/repo-commit/approval/{approvalRequestId}",
			summary: "Poll the status of a repo_commit approval request",
			description:
				"Called by the tedi DO drain loop (service binding only) to check whether a parked repo_commit approval has been resolved. Returns the raw status row so the DO can decide to proceed or wait.",
			mcp: { retired: true, audience: "service", hidden: true },
		})
		.input(
			z.object({
				approvalRequestId: z.string(),
				tediId: z.string(),
			}),
		)
		.output(
			z.object({
				status: z.string(),
				resolution: z.string().nullable().optional(),
			}),
		),
};
