import { and, eq, sql } from "drizzle-orm";
import type { DbClient } from "../client";
import { coreTable } from "../core-store/client";
import { mcpToolApprovalGrants as d1McpToolApprovalGrants } from "../schema/mcp-governance";
import { normalizeScopeSegment } from "@tedix/db/queries/mcp-grants";
import {
	ACTION_TYPE_OPT_IN_SUBJECT,
	activeActionTypeOptIns,
} from "@tedix/db/queries/mcp-action-type-opt-ins";

/**
 * An organization's changes to the everyday auto-approval default, stored as
 * organization-wide grant rows like action-type opt-ins:
 * `auto_approval:group_off:<group>`, `auto_approval:tool_on:<tool>` and
 * `auto_approval:tool_off:<tool>`. The subject `*` never equals a caller id,
 * so these rows can never satisfy a per-caller tool grant lookup.
 */
const AUTO_APPROVAL_ENTRY_KINDS = [
	"group_off",
	"tool_on",
	"tool_off",
	"agent_delegation_on",
] as const;
export type AutoApprovalEntryKind = (typeof AUTO_APPROVAL_ENTRY_KINDS)[number];
const AUTO_APPROVAL_SCOPE_PREFIX = "auto_approval:";
/** Value of the one `agent_delegation_on` row an organization can hold. */
export const AGENT_DELEGATION_ENTRY_VALUE = "owner_agent";

function autoApprovalScope(kind: AutoApprovalEntryKind, value: string): string {
	return `${AUTO_APPROVAL_SCOPE_PREFIX}${kind}:${normalizeScopeSegment(value)}`;
}

export interface OrganizationAutoApprovalEntries {
	disabledGroups: string[];
	addedTools: string[];
	removedTools: string[];
}

export async function listOrganizationAutoApproval(
	db: DbClient,
	args: { organizationId: string; nowIso?: string },
): Promise<OrganizationAutoApprovalEntries> {
	const mcpToolApprovalGrants = coreTable(db, d1McpToolApprovalGrants);
	const rows = await db
		.select({ scope: mcpToolApprovalGrants.toolId })
		.from(mcpToolApprovalGrants)
		.where(
			and(
				activeActionTypeOptIns(
					db,
					args.organizationId,
					args.nowIso ?? new Date().toISOString(),
				),
				sql`${mcpToolApprovalGrants.toolId} LIKE ${`${AUTO_APPROVAL_SCOPE_PREFIX}%`}`,
			),
		)
		.orderBy(mcpToolApprovalGrants.toolId)
		.limit(500);
	const out: OrganizationAutoApprovalEntries = {
		disabledGroups: [],
		addedTools: [],
		removedTools: [],
	};
	for (const { scope } of rows) {
		if (typeof scope !== "string") continue;
		const rest = scope.slice(AUTO_APPROVAL_SCOPE_PREFIX.length);
		const split = rest.indexOf(":");
		const kind = rest.slice(0, split);
		const value = rest.slice(split + 1);
		if (split < 1 || !value) continue;
		const list =
			kind === "group_off"
				? out.disabledGroups
				: kind === "tool_on"
					? out.addedTools
					: kind === "tool_off"
						? out.removedTools
						: null;
		if (list && !list.includes(value)) list.push(value);
	}
	return out;
}

/**
 * Is the organization's "verified agent may brief its tedis" policy on?
 * Off unless an owner or admin switched it on; an unreadable row means off.
 */
export async function isOrganizationAgentDelegationEnabled(
	db: DbClient,
	args: { organizationId: string; nowIso?: string },
): Promise<boolean> {
	const mcpToolApprovalGrants = coreTable(db, d1McpToolApprovalGrants);
	const [row] = await db
		.select({ id: mcpToolApprovalGrants.id })
		.from(mcpToolApprovalGrants)
		.where(
			and(
				activeActionTypeOptIns(
					db,
					args.organizationId,
					args.nowIso ?? new Date().toISOString(),
				),
				eq(
					mcpToolApprovalGrants.toolId,
					autoApprovalScope(
						"agent_delegation_on",
						AGENT_DELEGATION_ENTRY_VALUE,
					),
				),
			),
		)
		.limit(1);
	return Boolean(row);
}

/**
 * Turn one auto-approval change on or off. Callers check the owner/admin and
 * the critical floor. Turning off expires the row so its history stays
 * readable; adding a tool clears its removal and the reverse. Idempotent.
 */
export async function setOrganizationAutoApprovalEntry(
	db: DbClient,
	args: {
		organizationId: string;
		kind: AutoApprovalEntryKind;
		value: string;
		enabled: boolean;
		reason: string;
		nowIso?: string;
	},
): Promise<void> {
	const mcpToolApprovalGrants = coreTable(db, d1McpToolApprovalGrants);
	const nowIso = args.nowIso ?? new Date().toISOString();
	const scope = autoApprovalScope(args.kind, args.value);
	const opposite =
		args.kind === "tool_on"
			? autoApprovalScope("tool_off", args.value)
			: args.kind === "tool_off"
				? autoApprovalScope("tool_on", args.value)
				: null;
	const expire = (target: string) =>
		db
			.update(mcpToolApprovalGrants)
			.set({ expiresAt: nowIso })
			.where(
				and(
					activeActionTypeOptIns(db, args.organizationId, nowIso),
					eq(mcpToolApprovalGrants.toolId, target),
				),
			);
	if (!args.enabled) {
		await expire(scope);
		return;
	}
	if (opposite) await expire(opposite);
	const [existing] = await db
		.select({ id: mcpToolApprovalGrants.id })
		.from(mcpToolApprovalGrants)
		.where(
			and(
				activeActionTypeOptIns(db, args.organizationId, nowIso),
				eq(mcpToolApprovalGrants.toolId, scope),
			),
		)
		.limit(1);
	if (existing) return;
	await db.insert(mcpToolApprovalGrants).values({
		id: crypto.randomUUID(),
		organizationId: args.organizationId,
		subjectId: ACTION_TYPE_OPT_IN_SUBJECT,
		toolId: scope,
		grantKind: "always",
		reason: args.reason,
	});
}
