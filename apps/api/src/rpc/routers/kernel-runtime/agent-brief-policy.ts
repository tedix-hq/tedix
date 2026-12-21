import { humanReservedActionClasses } from "@tedix/api-contract/utils/delegation-autonomy-policy";
import { insertAuditEvent } from "@tedix/db/queries/audit/write";
import { isOrganizationAgentDelegationEnabled } from "@tedix/db/queries/mcp-auto-approval";
import type { BaseContext } from "../../orpc";
import { isActiveOwnerOrAdmin } from "../../org-membership";

export const AGENT_BRIEF_AUDIT_ACTION = "agent_delegation.brief_dispatched";

/**
 * May this delegation skip the human approval card because the organization
 * switched on "agents brief your tedis"? Only a verified external agent
 * session (principal and session both proven at the edge) acting for an active
 * owner or admin qualifies, and only for a brief at or below medium risk that
 * asks for nothing a person must approve. The tedi's own approvals still apply
 * to everything it writes. Off unless the organization turned the policy on.
 * Returns the acting user's id, or null when the card is still required.
 */
export async function authorizeVerifiedAgentBrief(
	context: BaseContext,
	input: {
		organizationId: string;
		content: string;
		risk: "low" | "medium" | "high" | "critical" | "unknown";
	},
): Promise<string | null> {
	if (!context.externalAgentPrincipalId || !context.externalAgentSessionId)
		return null;
	if (input.risk !== "low" && input.risk !== "medium") return null;
	if (humanReservedActionClasses(input.content).length > 0) return null;
	const actingUserId = context.descopeUserId ?? context.user?.sub;
	if (!actingUserId) return null;
	try {
		if (
			!(await isOrganizationAgentDelegationEnabled(context.db, {
				organizationId: input.organizationId,
			}))
		)
			return null;
		return (await isActiveOwnerOrAdmin(
			context,
			input.organizationId,
			actingUserId,
		))
			? actingUserId
			: null;
	} catch {
		// Fail closed: unreadable policy or membership keeps the card.
		return null;
	}
}

/** One audit row per brief, keyed by the Home run so a retry records it once. */
export async function recordAgentBriefAudit(
	context: BaseContext,
	input: {
		organizationId: string;
		runId: string;
		actingUserId: string;
		tediId: string;
		tediSlug?: string | null;
		workItemId?: string;
		risk: string;
		content: string;
	},
): Promise<void> {
	await insertAuditEvent(context.db, {
		id: `agent-brief-delegation:${input.runId}`,
		organizationId: input.organizationId,
		actorId: context.externalAgentPrincipalId ?? input.actingUserId,
		actorType: "external_agent",
		action: AGENT_BRIEF_AUDIT_ACTION,
		resourceType: "tedi",
		resourceId: input.tediId,
		metadata: {
			policy: "agent_delegation",
			runId: input.runId,
			externalAgentSessionId: context.externalAgentSessionId ?? null,
			actingUserId: input.actingUserId,
			tediSlug: input.tediSlug ?? null,
			workItemId: input.workItemId ?? null,
			risk: input.risk,
			brief: input.content.slice(0, 500),
		},
		ignoreDuplicates: true,
	});
}
