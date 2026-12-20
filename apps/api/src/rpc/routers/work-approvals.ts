import { safeExceptionTopology } from "../../lib/safe-log-metadata";

import { getWorkAdmissionSpecifications } from "@tedix/db/queries/work-items/admission-specifications";
import { implement } from "@orpc/server";
import { workApprovalsContract } from "@tedix/api-contract/contracts/work-approvals";
import { noteWorkItemChange } from "@tedix/db/core-store/work-change";
import {
	getWorkApprovalProposal,
	listWorkApprovalInbox,
} from "@tedix/db/queries/work-items/approval-reads";
import {
	decideWorkApproval,
	proposeWorkApproval,
} from "@tedix/db/queries/work-items/approvals";
import { WorkControlError } from "@tedix/db/queries/work-items/factory-validation";
import type { WorkApprovalInboxInput } from "@tedix/db/queries/durable-sqlite/organization-approval-rpc";
import { listDeckSourceObjectives } from "@tedix/db/queries/work-items/deck-sweep";
import { recordObservedLearningInteraction } from "../../services/learning-interaction-recorder";
import { requireFactoryAcceptance } from "../../services/factory-cycle";
import { organizationApprovalPilot } from "../../services/organization-interactions";
import { requireOrgId } from "../org-scope";
import { AUTHZ, withAuthorization } from "../orpc-authorization";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import {
	approvalListRowOutput,
	carryOutHomeDelegationDecision,
	decisionOutput,
	proposalOutput,
	rethrowApprovalError,
} from "./work-approvals-helpers";
import { verifiedActiveWorkActor } from "./work-items-principal";
import {
	assertWorkItemAccess,
	requireOwnerAdminWorkReader,
} from "./work-items/access-guards";

const approvalsOs = implement(workApprovalsContract).$context<BaseContext>();
const authenticatedOs = approvalsOs.use(withAuth);
const readOs = authenticatedOs.use(AUTHZ.messagingRead);
const requestOs = authenticatedOs.use(
	withAuthorization(
		{
			handlerOwnedUserAuthorization:
				"Proposal handlers derive the active requester from its credential and bind the request to the current organization's Work Item revision",
		},
		"mcp:work.write",
	),
);
const writeOs = authenticatedOs.use(
	withAuthorization(
		{
			handlerOwnedUserAuthorization:
				"Handlers derive the active requester/approver from the authenticated credential and scope every row to the current organization",
		},
		"mcp:messaging.write",
	),
);

/** The system's own human-addressed risk approvals use this full window. */
const MAX_WORK_APPROVAL_EXPIRY_DAYS = 30;

const proposeProcedure = requestOs.propose.handler(
	async ({ input, context }) => {
		const workItem = await assertWorkItemAccess(context, input.workItemId);
		const requestedAt = Date.now();
		const expiresAt = Date.parse(input.expiresAt);
		if (expiresAt <= requestedAt) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Work approval expiry must be in the future",
			);
		}
		const latestExpiry =
			requestedAt + MAX_WORK_APPROVAL_EXPIRY_DAYS * 86_400_000;
		if (expiresAt > latestExpiry) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				`Work approval expiry may be at most ${MAX_WORK_APPROVAL_EXPIRY_DAYS} days after the request (latest allowed: ${new Date(latestExpiry).toISOString()})`,
			);
		}
		const actor = await verifiedActiveWorkActor(context, workItem.orgId);
		if (input.action === "acceptance" && input.acceptanceContract)
			requireFactoryAcceptance(workItem.metadata, input.acceptanceContract);
		try {
			const proposal = await proposeWorkApproval(context.db, {
				id: crypto.randomUUID(),
				orgId: workItem.orgId,
				workItemId: workItem.id,
				workItemVersion: input.workItemVersion,
				action: input.action,
				acceptanceContract: input.acceptanceContract,
				authorityKey: input.authorityKey,
				proposal: input.proposal,
				requesterType: actor.type,
				requesterId: actor.id,
				requesterSessionId: actor.sessionId,
				externalSessionKey: actor.externalSessionKey,
				approverType: input.approverType,
				approverId: input.approverId,
				rationale: input.requestRationale,
				expiresAt: input.expiresAt,
				now: new Date(requestedAt).toISOString(),
			});
			if (proposal.approverType === "tedi" && proposal.expiresAt) {
				const wake = import("../../jobs/work-approval-redrive")
					.then(({ wakePendingWorkApproval }) =>
						wakePendingWorkApproval(context.env, context.db, {
							id: proposal.id,
							orgId: proposal.orgId,
							workItemId: proposal.workItemId,
							workItemVersion: proposal.workItemVersion,
							workItemTitle: workItem.title,
							action: proposal.action,
							authorityKey: proposal.authorityKey,
							proposal: proposal.proposal,
							requesterType: proposal.requesterType,
							requesterId: proposal.requesterId,
							approverId: proposal.approverId,
							rationale: proposal.rationale,
							expiresAt: proposal.expiresAt,
							version: proposal.version,
						}),
					)
					.catch((error) =>
						console.error("[work-approval] immediate tedi wake failed", {
							exception: safeExceptionTopology(error),
						}),
					);
				context.waitUntil?.(wake);
			}
			if (proposal.approverType === "user") {
				const push = import("../../services/work-coding-push")
					.then(({ deliverWorkApprovalPush }) =>
						deliverWorkApprovalPush(context, {
							id: proposal.id,
							orgId: proposal.orgId,
							approverType: proposal.approverType,
							approverId: proposal.approverId,
						}),
					)
					.catch((error) =>
						console.warn("[work-approval] web push failed", {
							exception: safeExceptionTopology(error),
						}),
					);
				context.waitUntil?.(push);
			}
			return proposalOutput(proposal);
		} catch (error) {
			rethrowApprovalError(error);
		}
	},
);

const decideProcedure = writeOs.decide.handler(async ({ input, context }) => {
	const orgId = requireOrgId(context);
	const actor = await verifiedActiveWorkActor(context, orgId);
	if (actor.type === "external_agent") {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Work approval decisions require the designated user or tedi credential",
		);
	}
	try {
		const params = {
			id: crypto.randomUUID(),
			orgId,
			proposalId: input.proposalId,
			expectedVersion: input.expectedProposalVersion,
			decision: input.decision,
			deciderType: actor.type,
			deciderId: actor.id,
			rationale: input.rationale,
			now: new Date().toISOString(),
		};
		const pilot = organizationApprovalPilot(context.env, orgId);
		const result = pilot && (await pilot.organizationApprovalDecide(params));
		if (result && "error" in result)
			throw new WorkControlError(result.error.code, result.error.message);
		const decision = result
			? result.receipt.decision
			: await decideWorkApproval(context.db, params);
		const proposal = result
			? result.receipt.proposal
			: await getWorkApprovalProposal(context.db, params);
		if (!proposal) {
			throw createError(
				ErrorCodes.NOT_FOUND,
				"Work approval proposal not found",
			);
		}
		if (result) noteWorkItemChange(orgId, proposal.workItemId);
		if (actor.type === "tedi" && proposal.action === "admission") {
			await carryOutHomeDelegationDecision(context, {
				orgId,
				proposal,
				decision,
				deciderTediId: actor.id,
			});
		}
		await recordObservedLearningInteraction(context, {
			organizationId: orgId,
			clientEventId: `work-approval:${decision.id}`,
			signalClass: "governance",
			eventKind: input.decision === "approved" ? "accepted" : "rejected",
			surface: "work-approvals",
			targetType: "work_item",
			targetId: proposal.workItemId,
			metadata: {
				decisionClass: proposal.authorityKey,
				decisionChoice: input.decision === "approved" ? "approve" : "reject",
				feedbackText: input.rationale,
			},
		});

		return {
			proposal: proposalOutput(proposal),
			decision: decisionOutput(decision),
		};
	} catch (error) {
		rethrowApprovalError(error);
	}
});

const listInboxProcedure = readOs.listInbox.handler(
	async ({ input, context }) => {
		const observedAt = new Date().toISOString();
		const orgId = requireOrgId(context);
		const actor = await verifiedActiveWorkActor(context, orgId);
		if (actor.type === "external_agent") {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Work approval inboxes require an eligible user or tedi approver credential",
			);
		}
		const inbox: WorkApprovalInboxInput = {
			orgId,
			proposalId: input.proposalId,
			statuses: input.statuses,
			workItemId: input.workItemId,
			projectId: input.projectId,
			authorityKey: input.authorityKey,
			party: { type: actor.type, id: actor.id, role: input.role ?? "approver" },
			cursor: input.cursor,
			limit: input.limit,
			observedAt,
		};
		const pilot = organizationApprovalPilot(context.env, orgId);
		const page = pilot
			? await pilot.organizationApprovalInbox(inbox)
			: await listWorkApprovalInbox(context.db, inbox);
		const [objectives, specifications] = await Promise.all([
			listDeckSourceObjectives(
				context.db,
				orgId,
				page.data.map((row) => row.workItem.id),
			),
			getWorkAdmissionSpecifications(context.db, {
				orgId,
				workItemIds: page.data.map((row) => row.workItem.id),
			}),
		]);
		return {
			data: page.data.flatMap((row) => {
				const output = approvalListRowOutput(row, specifications);
				if (!output) return [];
				const objective = objectives.get(row.workItem.id);
				return [
					{
						...output,
						canDecide:
							row.effectiveStatus === "pending" &&
							row.proposal.approverType === actor.type &&
							row.proposal.approverId === actor.id,
						...(objective ? { objective } : {}),
					},
				];
			}),
			nextCursor: page.nextCursor,
			hasMore: page.hasMore,
			observedAt,
		};
	},
);

const listAuditProcedure = readOs.listAudit.handler(
	async ({ input, context }) => {
		const observedAt = new Date().toISOString();
		const orgId = requireOrgId(context);
		await requireOwnerAdminWorkReader(
			context,
			orgId,
			"Reading the Work approval audit",
		);
		const page = await listWorkApprovalInbox(context.db, {
			orgId,
			proposalId: input.proposalId,
			statuses: input.statuses,
			workItemId: input.workItemId,
			projectId: input.projectId,
			authorityKey: input.authorityKey,
			cursor: input.cursor,
			limit: input.limit,
			observedAt,
		});
		const specifications = await getWorkAdmissionSpecifications(context.db, {
			orgId,
			workItemIds: page.data.map((row) => row.workItem.id),
		});
		return {
			data: page.data.flatMap((row) => {
				const output = approvalListRowOutput(row, specifications);
				return output ? [{ ...output, canDecide: false }] : [];
			}),
			nextCursor: page.nextCursor,
			hasMore: page.hasMore,
			observedAt,
		};
	},
);

export const workApprovalsContractRouter = approvalsOs.router({
	propose: proposeProcedure,
	decide: decideProcedure,
	listInbox: listInboxProcedure,
	listAudit: listAuditProcedure,
});
