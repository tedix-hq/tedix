import { HOME_MACHINE_WRITE_ACTION } from "@tedix/api-contract/schemas/machines";
import { getOrganizationById } from "@tedix/db/queries/organizations";
import { ownerToolCallDelegationRule } from "@tedix/api-contract/utils/delegated-approvals";
import { runtimeApprovalDelegate } from "../../services/delegated-runtime-approval";
import { baseErrorConstructors } from "@tedix/api-contract/errors";
import { safeExceptionTopology } from "../../lib/safe-log-metadata";
import { approvalDecision } from "@tedix/api-contract/utils/approval-decision";
import { ensurePendingToolReviewApprovals } from "../../services/tool-review-approvals";
import { implement } from "@orpc/server";
import { tediApprovalsContract } from "@tedix/api-contract/contracts/tedi-approvals";
import { approverEditedPayload } from "../../services/approval-edits";
import {
	resolveRuntimeApprovalTimeout,
	runtimeApprovalAuditAction,
} from "@tedix/api-contract/utils/runtime-approval-authority";
import { getApprovalRequestById } from "@tedix/db/queries/approval-reads";
import { resolveApprovalRequest } from "@tedix/db/queries/approvals";
import { resolveToolCatalogApprovalRequest } from "@tedix/db/queries/tool-review-approvals";
import { getAppByIdForOrganization } from "@tedix/db/queries/app-records";
import { type AuditActorType, insertAuditEvent } from "@tedix/db/queries/audit";
import { SKILL_DRAFT_PROMOTION_ACTION } from "@tedix/api-contract/schemas/skill-lifecycle-schemas";
import { settleApprovedSkillDraftPromotion } from "./skill-draft-promotion";
import type { TediApprovalRequest as DbApprovalRequest } from "@tedix/db/schema/approvals";
import { toJsonRecord } from "@tedix/db/utils/json";
import { publishMcpListChangedEventsSoon } from "../../lib/mcp-subscriptions";
import {
	observedLearningActor,
	recordObservedLearningInteraction,
} from "../../services/learning-interaction-recorder";
import { startIncrementalLessons } from "../../services/lesson-incremental-dispatch";
import { executeApprovedProvisionalPromotion } from "../../services/provisional-outcome-promotion";
import {
	assertOsApprovalAuthorization,
	withAuthorization,
} from "../orpc-authorization";
import { assertHomeMachineWriteOwner } from "../../services/home-machine-write";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import {
	isWorkPlatformApproval,
	requirePlatformApprovalHuman,
} from "./work-items/platform-approval";
import {
	settleHomeToolWriteApproval,
	signalApprovalWorkflow,
} from "./kernel/write-approval-settlement";
import { requireOrgId } from "../org-scope";
import {
	isPilotTediApprovalProposal,
	organizationInteractionPilotEnabled,
	pilotTediApprovalProposals,
} from "../../services/organization-interactions";
import {
	approvalInputHash,
	buildApprovalReviewManifest,
	normalizeApprovalRequest,
	normalizeCanonicalApprovalRequest,
} from "./tedi-approval-payload";

const approvalsOs = implement(tediApprovalsContract).$context<BaseContext>();
const authedOs = approvalsOs.use(withAuth);

/**
 * Get org ID from context (user auth) or return null (service binding).
 * Service binding callers verify ownership via the record's orgId instead.
 */
export function getOrganizationId(context: BaseContext): string | null {
	return context.organizationId ?? null;
}

function assertApprovalStillPending(input: {
	status: string;
	expiresAt: string;
}): void {
	const timeout = resolveRuntimeApprovalTimeout(input);
	if (!timeout.expired) return;
	throw createError(
		ErrorCodes.CONFLICT,
		`This approval request has expired; timeout policy defaulted to deny (${timeout.reason})`,
	);
}

export async function assertApprovalReviewAuthority(
	context: BaseContext,
	request: DbApprovalRequest,
) {
	if (isWorkPlatformApproval(request.payload))
		requirePlatformApprovalHuman(context, request.orgId);
	if (request.actionType === HOME_MACHINE_WRITE_ACTION)
		await assertHomeMachineWriteOwner(context, request);
	else assertOsApprovalAuthorization(context);
}

export const resolveReviewManifestProcedure = authedOs.resolveReviewManifest
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"Machine writes require the authenticated computer owner. Other requests require OS approval authority.",
			},
			"mcp:memory.admin",
		),
	)
	.handler(async ({ input, context }) => {
		const organizationId = requireOrgId(context, "approval manifest review");
		const manifest = await buildApprovalReviewManifest(
			context,
			organizationId,
			input.approvalRequestIds,
			{
				projectForViewer: false,
				assertAccess: (request) =>
					assertApprovalReviewAuthority(context, request),
			},
		);
		if (manifest.manifestHash !== input.expectedManifestHash) {
			throw createError(
				ErrorCodes.CONFLICT,
				"Approval review changed; reload the manifest before deciding",
			);
		}
		const actionById = new Map(
			manifest.actions.map((action) => [action.approval.id, action]),
		);
		if (
			new Set(input.decisions.map((decision) => decision.approvalRequestId))
				.size !== input.decisions.length ||
			input.decisions.some(
				(decision) =>
					!actionById.has(decision.approvalRequestId) ||
					actionById.get(decision.approvalRequestId)?.canonicalInputHash !==
						decision.expectedCanonicalInputHash,
			)
		) {
			throw createError(
				ErrorCodes.CONFLICT,
				"Approval decisions do not match the reviewed manifest",
			);
		}
		const principalByApprovalId = new Map<string, string>();
		const pilotProposals = new Map<string, DbApprovalRequest>();
		const usesPilot = organizationInteractionPilotEnabled(
			context.env,
			organizationId,
		);
		const idsToValidate = new Set(
			input.decisions.map((decision) => decision.approvalRequestId),
		);
		for (const approvalRequestId of idsToValidate) {
			const row = await getApprovalRequestById(context.db, approvalRequestId);
			if (!row || row.orgId !== organizationId) {
				throw createError(
					ErrorCodes.CONFLICT,
					"Approval review changed; reload the manifest before deciding",
				);
			}
			const reviewed = actionById.get(approvalRequestId);
			if (
				reviewed &&
				(await approvalInputHash(row)) !== reviewed.canonicalInputHash
			) {
				throw createError(
					ErrorCodes.CONFLICT,
					"Approval review changed; reload the manifest before deciding",
				);
			}
			const decision = input.decisions.find(
				(entry) => entry.approvalRequestId === row.id,
			);
			if (
				decision?.decision === "approve_for_grant" &&
				(row.actionType !== HOME_MACHINE_WRITE_ACTION ||
					typeof row.payload.grantKey !== "string")
			)
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"This approval has no machine grant",
				);
			await assertApprovalReviewAuthority(context, row);
			if (row.actionType === HOME_MACHINE_WRITE_ACTION)
				assertApprovalStillPending(row);
			principalByApprovalId.set(
				approvalRequestId,
				resolveApprovalPrincipal(context, row),
			);
			if (usesPilot && isPilotTediApprovalProposal(row))
				pilotProposals.set(approvalRequestId, row);
		}
		const results: Array<{
			approvalRequestId: string;
			outcome: "approved" | "vetoed" | "failed" | "unknown" | "conflict";
			reason: string;
		}> = [];

		// Vetoes are durable before the first approval can execute.
		for (const decision of input.decisions.filter(
			(decision) => decision.decision === "veto",
		)) {
			const resolvedBy = principalByApprovalId.get(decision.approvalRequestId);
			if (!resolvedBy)
				throw baseErrorConstructors.INTERNAL_SERVER_ERROR({
					message: "Missing validated approval principal",
				});
			const row = await getApprovalRequestById(
				context.db,
				decision.approvalRequestId,
			);
			const rejected = await resolveApprovalRequest(
				context.db,
				decision.approvalRequestId,
				{
					status: "rejected",
					resolvedBy,
					resolution: decision.resolution,
					expectedProposal: pilotProposals.get(decision.approvalRequestId),
				},
			);
			if (!row || !rejected) {
				results.push({
					approvalRequestId: decision.approvalRequestId,
					outcome: "conflict",
					reason: "Approval was no longer pending",
				});
				continue;
			}
			await signalApprovalWorkflow(context, rejected);
			await settleHomeToolWriteApproval(context, {
				approval: rejected,
				status: "rejected",
			});
			await insertAuditEvent(context.db, {
				organizationId,
				actorId: resolvedBy,
				actorType: approvalAuditActorType(context.authType),
				action: runtimeApprovalAuditAction({ status: "rejected" }),
				resourceType: "approval_request",
				resourceId: rejected.id,
				metadata: toJsonRecord({
					tediId: rejected.tediId,
					actionType: rejected.actionType,
					resolution: decision.resolution,
					reviewManifestHash: input.expectedManifestHash,
				}),
			});
			results.push({
				approvalRequestId: rejected.id,
				outcome: "vetoed",
				reason: decision.resolution ?? "Operator vetoed the action",
			});
		}

		for (const action of manifest.actions) {
			const decision = input.decisions.find(
				(candidate) =>
					candidate.approvalRequestId === action.approval.id &&
					candidate.decision !== "veto",
			);
			if (!decision) continue;
			const resolvedBy = principalByApprovalId.get(action.approval.id);
			if (!resolvedBy)
				throw baseErrorConstructors.INTERNAL_SERVER_ERROR({
					message: "Missing validated approval principal",
				});
			const row = await getApprovalRequestById(context.db, action.approval.id);
			if (!row) continue;
			const useGrant = decision.decision === "approve_for_grant";
			const approved = await resolveApprovalRequest(context.db, row.id, {
				status: "approved",
				...(row.actionType === HOME_MACHINE_WRITE_ACTION
					? {
							machineWriteScope: useGrant
								? ("grant" as const)
								: ("once" as const),
						}
					: {}),
				resolvedBy,
				resolution: decision.resolution,
				expectedProposal:
					row.actionType === HOME_MACHINE_WRITE_ACTION
						? row
						: pilotProposals.get(row.id),
			});
			if (!approved) {
				results.push({
					approvalRequestId: row.id,
					outcome: "conflict",
					reason: "Approval was no longer pending or is blocked",
				});
				continue;
			}
			await signalApprovalWorkflow(context, approved);
			await settleHomeToolWriteApproval(context, {
				approval: approved,
				status: "approved",
			});
			let promotionFailed = false;
			if (approved.actionType === SKILL_DRAFT_PROMOTION_ACTION) {
				try {
					await settleApprovedSkillDraftPromotion(
						context,
						approved,
						resolvedBy,
					);
				} catch (error) {
					console.error("Failed to keep approved flow draft", {
						exception: safeExceptionTopology(error),
					});
					promotionFailed = true;
				}
			}
			if (approved.actionType === "provisional_outcome_promotion") {
				try {
					const promotion = await executeApprovedProvisionalPromotion(
						context.db,
						{
							approval: approved,
							actorId: resolvedBy,
						},
					);
					if (!promotion) {
						promotionFailed = true;
					} else if (!promotion.replayed) {
						await insertAuditEvent(context.db, {
							organizationId: approved.orgId,
							actorId: resolvedBy,
							actorType: "user",
							action: "provisional_outcome.promoted",
							resourceType: "provisional_outcome",
							resourceId: promotion.outcome.id,
							metadata: {
								approvalRequestId: approved.id,
								executionReceiptId: promotion.receiptId,
							},
						});
					}
				} catch (error) {
					console.error("Failed to settle provisional promotion", {
						exception: safeExceptionTopology(error),
					});
					promotionFailed = true;
				}
			}
			await insertAuditEvent(context.db, {
				organizationId,
				actorId: resolvedBy,
				actorType: approvalAuditActorType(context.authType),
				action: runtimeApprovalAuditAction({ status: "approved" }),
				resourceType: "approval_request",
				resourceId: approved.id,
				metadata: toJsonRecord({
					tediId: approved.tediId,
					actionType: approved.actionType,
					reviewManifestHash: input.expectedManifestHash,
				}),
			});
			results.push({
				approvalRequestId: approved.id,
				outcome: promotionFailed ? "failed" : "approved",
				reason: promotionFailed
					? "Approval was recorded but the promotion failed"
					: "Approval was recorded and settlement was invoked",
			});
		}
		const settledManifest = await buildApprovalReviewManifest(
			context,
			organizationId,
			input.approvalRequestIds,
		);
		for (const result of results) {
			if (result.outcome !== "approved") continue;
			const settled = settledManifest.actions.find(
				(action) => action.approval.id === result.approvalRequestId,
			);
			if (settled?.approval.payload.kind !== "home_tool_write") continue;
			if (settled.execution.state === "failed") {
				result.outcome = "failed";
				result.reason = "The approved provider write recorded a failed receipt";
			} else if (settled.execution.state !== "succeeded") {
				result.outcome = "unknown";
				result.reason =
					"Approval ownership was recorded but no successful receipt exists; the provider call will not be retried automatically";
			}
		}
		return {
			manifest: settledManifest,
			results,
		};
	});

export function approvalAuditActorType(
	authType: BaseContext["authType"],
): AuditActorType {
	if (authType === "service-binding") return "service";
	if (authType === "apikey") return "api_key";
	return authType ?? "anonymous";
}

/** Resolve an approval request's deciding principal (approve or reject). */
export function resolveApprovalPrincipal(
	context: Pick<
		BaseContext,
		| "authType"
		| "apiKey"
		| "gatewayEndUserId"
		| "browserAgentSeat"
		| "tediId"
		| "user"
		| "ownerHostSessionId"
		| "externalAgentPrincipalId"
		| "organizationId"
	>,
	request: Pick<DbApprovalRequest, "payload"> &
		Partial<Pick<DbApprovalRequest, "actionType" | "tediId" | "orgId">>,
): string {
	if (isWorkPlatformApproval(request.payload))
		return `user:${requirePlatformApprovalHuman(context, request.orgId)}`;
	if (request.actionType === HOME_MACHINE_WRITE_ACTION) {
		if (
			context.authType !== "user" ||
			context.tediId ||
			context.ownerHostSessionId ||
			context.externalAgentPrincipalId ||
			context.browserAgentSeat ||
			!context.user?.sub ||
			context.user.sub !== request.payload.approverUserId
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only the signed-in computer owner can decide this write",
			);
		return `user:${context.user.sub}`;
	}
	if (request.actionType === "connection.personal_read") {
		if (
			context.authType !== "user" ||
			context.tediId ||
			context.ownerHostSessionId ||
			context.externalAgentPrincipalId ||
			!context.user?.sub ||
			context.user.sub !== request.payload.approverUserId
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only the signed-in mailbox owner may decide this read",
			);
		return `user:${context.user.sub}`;
	}
	if (
		request.payload.kind === "mcp_tool_call" &&
		request.payload.requestingAgent
	) {
		const requester = request.payload.requestingAgent as Record<
			string,
			unknown
		>;
		if (
			context.authType !== "user" ||
			context.tediId ||
			context.ownerHostSessionId ||
			context.externalAgentPrincipalId ||
			!context.user?.sub ||
			context.user.sub !== request.payload.approverUserId ||
			context.user.sub === requester.principalId
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only the designated human approver may decide this agent's exact call",
			);
		return `user:${context.user.sub}`;
	}
	// A tedi never decides its own request: someone else has to. The embedded
	// chat is the one place its runtime relays a person's click, shown by the
	// host user it carries or by the confirmation it asked that person for.
	if (
		context.tediId &&
		context.tediId === request.tediId &&
		!context.gatewayEndUserId &&
		request.actionType !== "embedded_user_confirmation"
	) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"A tedi cannot decide its own approval request",
		);
	}
	if (
		request.payload.kind === "product_motion_rig_admission_v1" ||
		request.payload.kind === "payment_budget_override"
	) {
		if (context.authType !== "user" || context.tediId || !context.user?.sub) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"This approval requires an authenticated human approver",
			);
		}
		return `user:${context.user.sub}`;
	}
	if (context.gatewayEndUserId) return `user:${context.gatewayEndUserId}`;
	if (context.authType === "tedi" && context.tediId)
		return `tedi:${context.tediId}`;
	if (context.authType === "apikey" && context.apiKey) {
		const keyId = context.apiKey.id;
		return request.actionType === "os_gadget_execution"
			? `apikey:${keyId}`
			: keyId;
	}
	return context.user?.sub ?? context.authType ?? "unknown";
}

// Keep the approval-rules sweep's machine scope and ordinary OS approval
// authority. A machine write has a narrower, owner-specific decision path.
export const resolveProcedure = authedOs.resolve
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"Machine writes require the authenticated computer owner. Other requests require OS approval authority.",
			},
			"mcp:memory.admin",
		),
	)
	.handler(async ({ input, context }) => {
		const orgId = getOrganizationId(context);

		const observed = await getApprovalRequestById(context.db, input.id);
		if (!observed) {
			throw createError(ErrorCodes.NOT_FOUND, "Approval request not found");
		}
		if (orgId && observed.orgId !== orgId) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Access denied to this approval request",
			);
		}
		await assertApprovalReviewAuthority(context, observed);
		if (
			observed.actionType === "payment_budget_override" &&
			orgId !== observed.orgId
		) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Budget override review requires membership in its organization",
			);
		}
		if (observed.status !== "pending") {
			if (
				observed.actionType === "mcp.tool_catalog_change" &&
				observed.status === "cancelled"
			) {
				throw createError(
					ErrorCodes.CONFLICT,
					"These tools changed since this card was created. Refresh to review the latest card; no decision was recorded.",
				);
			}
			throw createError(
				ErrorCodes.CONFLICT,
				`Cannot resolve request with status "${observed.status}"`,
			);
		}

		assertApprovalStillPending(observed);
		const usesPilotProposal =
			isPilotTediApprovalProposal(observed) &&
			organizationInteractionPilotEnabled(context.env, observed.orgId);
		const existing = usesPilotProposal
			? (
					await pilotTediApprovalProposals(context.env, observed.orgId, [
						observed,
					])
				)[0]!
			: observed;

		const recommendation = approvalDecision(
			normalizeCanonicalApprovalRequest(existing),
		);
		if (
			input.delegateRecommendation &&
			input.status !== recommendation.recommendation
		) {
			throw createError(
				ErrorCodes.CONFLICT,
				"The recommendation changed; refresh this request.",
			);
		}
		if (input.delegateRecommendation) {
			input.resolution = `Decide for me: ${recommendation.recommendation}. ${recommendation.reason}`;
		}
		const machineDecider = Boolean(
			context.browserAgentSeat ||
			context.externalAgentPrincipalId ||
			context.ownerHostSessionId ||
			(context.tediId &&
				!context.gatewayEndUserId &&
				existing.actionType !== "embedded_user_confirmation"),
		);
		const delegationEnabled =
			machineDecider &&
			(await getOrganizationById(context.db, existing.orgId))?.metadata
				?.delegatedApprovals?.enabled === true;
		const delegated = delegationEnabled
			? await runtimeApprovalDelegate(context, existing)
			: null;
		if (delegationEnabled && !delegated) {
			const rule =
				existing.actionType === "mcp.tool_call"
					? ownerToolCallDelegationRule(existing.payload, existing.orgId)
					: undefined;
			throw createError(
				ErrorCodes.FORBIDDEN,
				rule && !rule.eligible
					? `This approval requires its owner: ${rule.reason} (rule ${rule.rule}, from ${rule.source})`
					: "This approval requires its owner; no reversible internal tool class and standing delegation apply",
			);
		}
		if (delegated && !input.resolution?.trim())
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Explain the delegated decision",
			);
		const resolvedBy = delegated
			? `${delegated.actorType}:${delegated.actorId}`
			: resolveApprovalPrincipal(context, existing);
		if (
			isWorkPlatformApproval(existing.payload) &&
			(input.delegateRecommendation ||
				(input.edits && Object.keys(input.edits).length))
		)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Decide this exact platform call without editing or delegation",
			);
		const edited =
			existing.actionType === HOME_MACHINE_WRITE_ACTION
				? undefined
				: approverEditedPayload(context, existing, input, resolvedBy);

		const resolutionParams = {
			status: input.status,
			resolvedBy,
			policyDecider:
				!delegated &&
				!context.ownerHostSessionId &&
				!context.externalAgentPrincipalId &&
				!context.browserAgentSeat
					? context.gatewayEndUserId ||
						(context.authType === "user" && context.user?.sub)
						? {
								type: "user" as const,
								id: (context.gatewayEndUserId ?? context.user!.sub)!,
							}
						: context.tediId
							? { type: "tedi" as const, id: context.tediId }
							: undefined
					: undefined,
			resolution: input.resolution,
			...(usesPilotProposal || isWorkPlatformApproval(existing.payload)
				? {
						expectedProposal: {
							orgId: observed.orgId,
							payload: observed.payload,
						},
					}
				: {}),
			...(delegated
				? { delegatedApproval: { ...delegated, reason: input.resolution! } }
				: {}),
			...(existing.actionType === HOME_MACHINE_WRITE_ACTION &&
			input.status === "approved"
				? { machineWriteScope: "once" as const, expectedProposal: existing }
				: edited
					? { payload: edited.payload }
					: {}),
		};
		const resolved =
			existing.actionType === "mcp.tool_catalog_change" &&
			input.status === "approved"
				? await resolveToolCatalogApprovalRequest(context.db, input.id, {
						...resolutionParams,
						status: "approved",
					})
				: await resolveApprovalRequest(context.db, input.id, resolutionParams);

		if (!resolved) {
			if (
				existing.actionType === "mcp.tool_catalog_change" &&
				typeof existing.payload.appId === "string"
			) {
				const app = await getAppByIdForOrganization(
					context.db,
					existing.payload.appId,
					existing.orgId,
				);
				if (app)
					await ensurePendingToolReviewApprovals(context.db, {
						organizationId: existing.orgId,
						appId: app.id,
						appName: app.name,
					});
				throw createError(
					ErrorCodes.CONFLICT,
					"These tools changed since this card was created. Refresh to review the latest card; no decision was recorded.",
				);
			}
			throw createError(
				ErrorCodes.CONFLICT,
				"Failed to resolve request. It may have already been resolved.",
			);
		}

		if (resolved.status === "pending")
			return normalizeApprovalRequest(resolved, context);

		// Emit audit event
		await insertAuditEvent(context.db, {
			organizationId: orgId ?? existing.orgId,
			actorId: resolvedBy,
			actorType:
				delegated?.actorType ?? approvalAuditActorType(context.authType),
			action: runtimeApprovalAuditAction({ status: input.status }),
			resourceType: "approval_request",
			resourceId: input.id,
			metadata: toJsonRecord({
				tediId: resolved.tediId,
				actionType: resolved.actionType,
				resolution: input.resolution,
				delegatedRecommendation: input.delegateRecommendation === true,
				...(edited ? { approverEdits: edited.changes } : {}),
			}),
		});
		await signalApprovalWorkflow(context, resolved);
		if (
			input.status === "approved" &&
			resolved.actionType === "mcp.tool_catalog_change" &&
			typeof resolved.payload.appId === "string"
		) {
			const app = await getAppByIdForOrganization(
				context.db,
				resolved.payload.appId,
				resolved.orgId,
			);
			if (app)
				publishMcpListChangedEventsSoon(
					context.waitUntil,
					context.env,
					{
						apps: [app],
						organizationId: resolved.orgId,
					},
					[
						"notifications/tools/list_changed",
						"notifications/resources/list_changed",
					],
				);
		}

		// Home tool-write execution hook (v1): an approved "home_tool_write"
		// approval executes the SERVER-STORED call exactly once; a rejection
		// closes the Home run without executing. No-op for every other payload
		// kind. This runs strictly AFTER the pending→resolved transition above
		// (the exactly-once latch) and is fail-soft — execution failures land on
		// the Home run, never on this resolve response.
		await settleHomeToolWriteApproval(context, {
			approval: resolved,
			status: input.status,
		});
		if (
			input.status === "approved" &&
			resolved.actionType === SKILL_DRAFT_PROMOTION_ACTION
		) {
			try {
				await settleApprovedSkillDraftPromotion(context, resolved, resolvedBy);
			} catch (error) {
				console.error("Failed to keep approved flow draft", {
					exception: safeExceptionTopology(error),
				});
			}
		}
		if (
			input.status === "approved" &&
			resolved.actionType === "provisional_outcome_promotion"
		) {
			try {
				const promotion = await executeApprovedProvisionalPromotion(
					context.db,
					{
						approval: resolved,
						actorId: resolvedBy,
					},
				);
				if (promotion && !promotion.replayed) {
					await insertAuditEvent(context.db, {
						organizationId: resolved.orgId,
						actorId: resolvedBy,
						actorType: "user",
						action: "provisional_outcome.promoted",
						resourceType: "provisional_outcome",
						resourceId: promotion.outcome.id,
						metadata: {
							approvalRequestId: resolved.id,
							executionReceiptId: promotion.receiptId,
						},
					});
				}
			} catch (error) {
				console.error("Failed to settle provisional promotion", {
					exception: safeExceptionTopology(error),
				});
			}
		}
		await recordObservedLearningInteraction(context, {
			organizationId: orgId ?? existing.orgId,
			clientEventId: `approval:${resolved.id}:${input.status}`,
			signalClass: "governance",
			eventKind: input.status === "approved" ? "accepted" : "rejected",
			surface: "tedi-approvals",
			tediId: resolved.tediId,
			issueKey: `approval:${resolved.actionType}`,
			targetType: "approval_request",
			targetId: resolved.id,
			runId: resolved.workflowId ?? undefined,
			metadata: {
				actionType: resolved.actionType,
				status: input.status,
				hadResolution: Boolean(input.resolution),
				feedbackText: input.resolution ?? null,
				...(edited
					? { editedFields: edited.changes.map((change) => change.field) }
					: {}),
			},
		});

		const actor = observedLearningActor(context);
		if (actor.actorType === "user" && actor.actorId)
			await startIncrementalLessons(context.env, resolved.orgId, actor.actorId);
		// An owner's parked tool call ran during the settle above; the person who
		// approved it sees "Done" or "Failed" in this same response.
		const settled =
			resolved.actionType === "mcp.tool_call" && input.status === "approved"
				? await getApprovalRequestById(context.db, resolved.id)
				: undefined;
		return normalizeApprovalRequest(settled ?? resolved, context);
	});
