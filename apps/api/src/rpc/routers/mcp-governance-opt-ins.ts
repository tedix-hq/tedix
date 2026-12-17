import { createError, ErrorCodes } from "../orpc";
import {
	autoApprovalToolName,
	PLATFORM_AUTO_APPROVAL_GROUPS,
} from "@tedix/api-contract/utils/kernel-write-approval";
import {
	humanReservedActionClasses,
	isPlatformCriticalActionType,
} from "@tedix/api-contract/utils/delegation-autonomy-policy";
import {
	AGENT_DELEGATION_ENTRY_VALUE,
	isOrganizationAgentDelegationEnabled,
	listOrganizationAutoApproval,
	setOrganizationAutoApprovalEntry,
} from "@tedix/db/queries/mcp-auto-approval";
import {
	findActionTypeOptIn,
	listActionTypeOptIns as listActionTypeOptInsQuery,
	setActionTypeOptIn as setActionTypeOptInQuery,
} from "@tedix/db/queries/mcp-action-type-opt-ins";
import { emitAuditEvent } from "../audit-helpers";
import { requireOrgId } from "../org-scope";
import { isActiveOwnerOrAdmin } from "../org-membership";
import { AUTHZ } from "../orpc-authorization";
import {
	serviceOs,
	assertGatewayOrganization,
	authOs,
} from "./mcp-governance-context";

function organizationAutoApprovalView(
	entries: {
		disabledGroups: string[];
		addedTools: string[];
		removedTools: string[];
	},
	agentDelegation: boolean,
) {
	return {
		groups: PLATFORM_AUTO_APPROVAL_GROUPS.map((group) => ({
			id: group.id,
			label: group.label,
			enabled: !entries.disabledGroups.includes(group.id),
		})),
		addedTools: entries.addedTools,
		removedTools: entries.removedTools,
		agentDelegation,
	};
}

export const resolveActionTypeOptIn = serviceOs.resolveActionTypeOptIn.handler(
	async ({ input, context }) => {
		await assertGatewayOrganization(context, input.organizationId);
		// Re-checked here so a row written before a class became critical
		// can never approve it.
		if (isPlatformCriticalActionType(input.actionType))
			return { approved: false, grantId: null };
		const optIn = await findActionTypeOptIn(context.db, input);
		return { approved: Boolean(optIn), grantId: optIn?.grantId ?? null };
	},
);

export const listActionTypeOptIns = authOs.listActionTypeOptIns
	.use(AUTHZ.settingsRead)
	.handler(async ({ context }) => ({
		data: await listActionTypeOptInsQuery(context.db, {
			organizationId: requireOrgId(context),
		}),
	}));

export const getOrganizationAutoApproval = authOs.getOrganizationAutoApproval
	.use(AUTHZ.settingsRead)
	.handler(async ({ context }) => {
		const organizationId = requireOrgId(context);
		const [entries, agentDelegation] = await Promise.all([
			listOrganizationAutoApproval(context.db, { organizationId }),
			isOrganizationAgentDelegationEnabled(context.db, { organizationId }),
		]);
		return organizationAutoApprovalView(entries, agentDelegation);
	});

export const setOrganizationAutoApproval = authOs.setOrganizationAutoApproval
	.use(AUTHZ.settingsWrite)
	.handler(async ({ input, context }) => {
		const organizationId = requireOrgId(context);
		// A person decides; a tedi, agent or key holding settings:write cannot
		// widen its own approvals.
		if (
			context.authType !== "user" ||
			!context.userId ||
			!(await isActiveOwnerOrAdmin(context, organizationId, context.userId))
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only an organization owner or admin can change what runs without asking",
			);
		const reason = `set by user:${context.userId}`;
		const auditContext = {
			organizationId,
			actorId: context.userId,
			actorType: "user" as const,
			resourceType: "organization",
			resourceId: organizationId,
		};
		if (input.kind === "agentDelegation") {
			await setOrganizationAutoApprovalEntry(context.db, {
				organizationId,
				kind: "agent_delegation_on",
				value: AGENT_DELEGATION_ENTRY_VALUE,
				enabled: input.enabled,
				reason,
			});
			await emitAuditEvent(context.db, {
				...auditContext,
				action: "agent_delegation_policy.changed",
				metadata: { enabled: input.enabled },
			});
		} else if (input.kind === "group") {
			if (!PLATFORM_AUTO_APPROVAL_GROUPS.some((g) => g.id === input.groupId))
				throw createError(
					ErrorCodes.BAD_REQUEST,
					`Unknown group "${input.groupId}"`,
				);
			await setOrganizationAutoApprovalEntry(context.db, {
				organizationId,
				kind: "group_off",
				value: input.groupId,
				enabled: !input.enabled,
				reason,
			});
			await emitAuditEvent(context.db, {
				...auditContext,
				action: "auto_approval_policy.changed",
				metadata: { groupId: input.groupId, enabled: input.enabled },
			});
		} else {
			const toolName = autoApprovalToolName(input.toolName);
			if (input.mode === "auto" && humanReservedActionClasses(toolName).length)
				throw createError(
					ErrorCodes.BAD_REQUEST,
					`"${toolName}" is a critical action and always asks for approval`,
				);
			for (const kind of ["tool_on", "tool_off"] as const)
				await setOrganizationAutoApprovalEntry(context.db, {
					organizationId,
					kind,
					value: toolName,
					enabled:
						(kind === "tool_on" && input.mode === "auto") ||
						(kind === "tool_off" && input.mode === "ask"),
					reason,
				});
			await emitAuditEvent(context.db, {
				...auditContext,
				action: "auto_approval_policy.changed",
				metadata: { toolName, mode: input.mode },
			});
		}
		const [entries, agentDelegation] = await Promise.all([
			listOrganizationAutoApproval(context.db, { organizationId }),
			isOrganizationAgentDelegationEnabled(context.db, { organizationId }),
		]);
		return organizationAutoApprovalView(entries, agentDelegation);
	});

export const setActionTypeOptIn = authOs.setActionTypeOptIn
	.use(AUTHZ.settingsWrite)
	.handler(async ({ input, context }) => {
		const organizationId = requireOrgId(context);
		// A person decides; a tedi, agent or key holding apps:write cannot
		// widen its own approvals.
		if (
			context.authType !== "user" ||
			!context.userId ||
			!(await isActiveOwnerOrAdmin(context, organizationId, context.userId))
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only an organization owner or admin can change which actions run without asking",
			);
		if (input.enabled && isPlatformCriticalActionType(input.actionType))
			throw createError(
				ErrorCodes.BAD_REQUEST,
				`"${input.actionType}" is a platform-critical action and always asks for approval`,
			);
		const optIn = await setActionTypeOptInQuery(context.db, {
			organizationId,
			actionType: input.actionType,
			enabled: input.enabled,
			reason: `set by user:${context.userId}`,
		});
		await emitAuditEvent(context.db, {
			organizationId,
			actorId: context.userId,
			actorType: "user",
			action: "action_type_opt_in.changed",
			resourceType: "organization",
			resourceId: organizationId,
			metadata: { actionType: input.actionType, enabled: input.enabled },
		});
		return {
			actionType: input.actionType,
			enabled: input.enabled,
			optIn: optIn ?? null,
		};
	});
