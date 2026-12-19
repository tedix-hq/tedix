import { createRouterClient } from "@orpc/server";
import {
	PLATFORM_APPROVAL_TRANSPORT,
	WorkPlatformCallSchema,
} from "@tedix/api-contract/schemas/work-platform-approval";
import { isPlatformPrincipal } from "@tedix/auth/types";
import { createApprovalRequestWithAudit } from "@tedix/db/queries/approvals/create";
import { resolveAuthorizedExternalAgentMcpSession } from "@tedix/db/queries/external-agent-identity/mcp-credentials";
import { consumeOwnerToolApproval } from "@tedix/db/queries/owner-tool-approvals/consumption";
import {
	findPendingOwnerToolApproval,
	getApprovalAnchor,
} from "@tedix/db/queries/owner-tool-approvals/lookup";
import { findAgentApprovalWork } from "@tedix/db/queries/work-items/attempt-reads";
import { getScopedWorkItem } from "@tedix/db/queries/work-items/factory-state";
import { getOrganizationById } from "@tedix/db/queries/organizations/records";
import type { TediApprovalRequest } from "@tedix/db/schema/approvals";
import { buildSurfaceUrl } from "@tedix/tenant-directory";
import { platformDomain } from "@tedix/worker-kit/platform-hosts";
import { canonicalDigest } from "../../../lib/blueprint-digest";
import { type BaseContext, createError, ErrorCodes } from "../../orpc";
import { withAuthorization } from "../../orpc-authorization";
import { workApprovalScopeDigest } from "../owner-tool-call-identity";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { assertWorkItemAccess } from "./access-guards";
import { authOs } from "./work-authorization";

export const requestWorkPlatformApprovalProcedure = authOs
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"Only a verified external agent holding the live Work Attempt may request this approval",
			},
			"mcp:work.write",
		),
	)
	.requestPlatformApproval.handler(async ({ input, context }) => {
		const principalId = context.externalAgentPrincipalId;
		const sessionId = context.externalAgentSessionId;
		const clientRecordId = context.externalAgentClientRecordId;
		if (!principalId || !sessionId || !clientRecordId)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"A verified runner session is required",
			);
		const work = await assertWorkItemAccess(context, input.id);
		const now = new Date().toISOString();
		const requestingAgent = { principalId, sessionId, clientRecordId };
		const verified = await resolveAuthorizedExternalAgentMcpSession(
			context.db,
			{
				...requestingAgent,
				organizationId: work.orgId,
				now,
			},
		);
		const attempt =
			verified &&
			(await findAgentApprovalWork(context.db, {
				orgId: work.orgId,
				principalId,
				externalSessionKey: verified.session.externalSessionKey,
				now,
			}));
		if (attempt?.workItemId !== work.id || work.disposition !== "accepted")
			throw createError(
				ErrorCodes.FORBIDDEN,
				"This request needs your live Attempt on the accepted Work Item",
			);

		const workScopeDigest = await workApprovalScopeDigest(work);
		const target = {
			transport: PLATFORM_APPROVAL_TRANSPORT,
			endpoint: "toolSchemaSync/run",
		};
		const fingerprint = await canonicalDigest({
			organizationId: work.orgId,
			workItemId: work.id,
			workScopeDigest,
			principalId,
			target,
			tool: input.tool,
			args: input.args,
			reason: input.reason,
		});
		const [organization, pending] = await Promise.all([
			getOrganizationById(context.db, work.orgId),
			findPendingOwnerToolApproval(context.db, {
				organizationId: work.orgId,
				fingerprint,
				now,
			}),
		]);
		if (!organization)
			throw createError(ErrorCodes.NOT_FOUND, "Organization not found");
		const origin = buildSurfaceUrl("os", organization.slug, {
			platformDomain: platformDomain(context.env),
		});
		if (!origin)
			throw createError(ErrorCodes.NOT_FOUND, "Organization OS is unavailable");
		const approvalRequestId = pending?.id ?? crypto.randomUUID();
		if (!pending) {
			const anchor = await getApprovalAnchor(context.db, work.orgId, null);
			if (!anchor)
				throw createError(
					ErrorCodes.NOT_FOUND,
					"Organization has no shared approval queue",
				);
			await createApprovalRequestWithAudit(
				context.db,
				{
					id: approvalRequestId,
					orgId: work.orgId,
					tediId: anchor.id,
					actionType: "mcp.tool_call",
					description: `Run tool schema sync for ${input.args.endpoints[0]} and regenerate its tool ID. Only a signed-in platform administrator can run this exact call. Reason: ${input.reason}`,
					payload: {
						kind: "mcp_tool_call",
						appSlug: "tedix",
						toolId: input.tool,
						target,
						args: input.args,
						reason: input.reason,
						fingerprint,
						requestingAgent,
						requestingAttemptId: attempt.attemptId,
						requestingWorkScopeDigest: workScopeDigest,
						workItemId: work.id,
					},
					createdAt: now,
					expiresAt: new Date(
						Date.parse(now) + 24 * 60 * 60 * 1000,
					).toISOString(),
				},
				{
					organizationId: work.orgId,
					actorType: "external_agent",
					actorId: principalId,
					action: "approval.requested",
					resourceType: "approval_request",
					resourceId: approvalRequestId,
					metadata: { workItemId: work.id, toolId: input.tool },
				},
			);
		}
		return {
			approvalRequestId,
			status: "pending" as const,
			url: `${origin.replace(/\/+$/, "")}/work?tab=needs-you&type=approvals&approval=${approvalRequestId}`,
		};
	});

export function isWorkPlatformApproval(
	payload: Record<string, unknown>,
): boolean {
	return (
		payload.kind === "mcp_tool_call" &&
		isRecord(payload.target) &&
		payload.target.transport === PLATFORM_APPROVAL_TRANSPORT
	);
}

export function requirePlatformApprovalHuman(
	context: Pick<
		BaseContext,
		| "authType"
		| "user"
		| "organizationId"
		| "tediId"
		| "ownerHostSessionId"
		| "externalAgentPrincipalId"
		| "browserAgentSeat"
	>,
	organizationId?: string,
): string {
	if (
		context.authType !== "user" ||
		!context.user?.sub ||
		context.organizationId !== organizationId ||
		!organizationId ||
		context.tediId ||
		context.ownerHostSessionId ||
		context.externalAgentPrincipalId ||
		context.browserAgentSeat ||
		!isPlatformPrincipal({ user: context.user })
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Only a signed-in platform administrator in this organization can decide this call",
		);
	return context.user.sub;
}

/** Invoke the existing platform procedure under the approving user's actual context. */
export async function executeWorkPlatformApproval(
	context: BaseContext,
	approval: TediApprovalRequest,
) {
	const userId = requirePlatformApprovalHuman(context, approval.orgId);
	const {
		target,
		toolId,
		args,
		workItemId,
		requestingWorkScopeDigest,
		fingerprint,
	} = approval.payload;
	const call = WorkPlatformCallSchema.safeParse({ tool: toolId, args });
	if (
		approval.resolvedBy !== `user:${userId}` ||
		!isWorkPlatformApproval(approval.payload) ||
		!isRecord(target) ||
		target.endpoint !== "toolSchemaSync/run" ||
		!call.success ||
		typeof fingerprint !== "string" ||
		typeof workItemId !== "string" ||
		typeof requestingWorkScopeDigest !== "string"
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Approval no longer matches the exact platform call",
		);
	const work = await getScopedWorkItem(context.db, approval.orgId, workItemId);
	if (
		work.disposition !== "accepted" ||
		(await workApprovalScopeDigest(work)) !== requestingWorkScopeDigest
	)
		throw createError(
			ErrorCodes.CONFLICT,
			"The Work changed after this call was requested",
		);

	const { toolSchemaSyncContractRouter } = await import("../tool-schema-sync");
	const sync = createRouterClient(toolSchemaSyncContractRouter, { context });
	const { apply: _apply, ...previewArgs } = call.data.args;
	const plan = await sync.preview(previewArgs);
	const item = plan.items[0];
	if (
		plan.items.length !== 1 ||
		!item?.toolUuid ||
		item.endpoint !== call.data.args.endpoints[0] ||
		(item.status !== "wouldUpdate" && item.status !== "inSync")
	)
		throw createError(
			ErrorCodes.CONFLICT,
			"Schema sync no longer targets exactly one existing tool row",
		);
	if (
		!(await consumeOwnerToolApproval(context.db, {
			id: approval.id,
			organizationId: approval.orgId,
			fingerprint,
			now: new Date().toISOString(),
			work: { id: work.id, version: work.version },
		}))
	)
		throw createError(
			ErrorCodes.CONFLICT,
			"Approval expired, was already used, or its Work changed",
		);
	return sync.run(call.data.args);
}
