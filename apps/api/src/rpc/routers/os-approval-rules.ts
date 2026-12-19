/**
 * oRPC Tedix OS Auto-Approval Rules Router
 *
 * Per-organization rules that auto-resolve pending tedi approval requests
 * matching an action kind and optional exact tool/verb scope. Creation and
 * the manual sweep share one matcher; settlement records the deciding rule.
 */

import { call, implement, ORPCError } from "@orpc/server";
import { osApprovalRulesContract } from "@tedix/api-contract/contracts/os-approval-rules";
import type {
	OsApprovalRule,
	OsApprovalRuleMatch,
} from "@tedix/api-contract/contracts/os-approval-rules";
import { coreQueryDb } from "@tedix/db/core-store/scope";
import { listApprovalRequests } from "@tedix/db/queries/approval-reads";
import {
	countEnabledOsApprovalRules,
	createOsApprovalRule,
	deleteOsApprovalRule,
	findEnabledOsApprovalRuleByScope,
	getOsApprovalRule,
	listOsApprovalRules,
	getOrganizationApprovalPolicy,
	MAX_ENABLED_OS_APPROVAL_RULES,
	setOsApprovalRuleEnabled,
} from "@tedix/db/queries/os-approval-rules";
import { approvalRuleInForce } from "@tedix/api-contract/utils/organization-approval-policy";
import { OrganizationApprovalRuleSchema } from "@tedix/api-contract/schemas/organization-approval-policy";

import type { OsApprovalRuleRow } from "@tedix/db/schema/os-approval-rules";
import { withOrg } from "../org-scope";
import {
	AUTHZ,
	withAuthorization,
	hasRequiredScope,
} from "../orpc-authorization";
import {
	type BaseContext,
	createError,
	createReasonedError,
	ErrorCodes,
} from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import { osAudit } from "../os-audit";
import { OS_APPROVAL_RULES_AUDIT } from "../os-audit-approval-rules";
import { matchingApprovalRule, recordRuleUse } from "./approval-rule-matcher";
import { resolveCreator } from "./workspace-request-context";
import { verifiedActiveUserMembership } from "./work-items-user-membership";
import { requireActivePrincipal } from "@tedix/db/queries/work-items/factory-validation";

const rulesOs = implement(osApprovalRulesContract).$context<BaseContext>();
const authed = rulesOs.use(withAuth).use(osAudit(OS_APPROVAL_RULES_AUDIT));
// Reading rules mirrors reading the approval queue (`tediApprovals.list`,
// human plane tedis:read) and additionally admits the Tedix OS read verb;
// mutating rules and sweeping mirror `tediApprovals.resolve` — the sweep MUST
// carry the exact resolve guard, because it invokes that procedure per match.
// Both now share the interned `AUTHZ.osApprove` middleware, which keeps the
// approval domain's mcp:memory.admin machine plane and accepts os:approve or
// settings:manage on the human plane.
const readRules = authed.use(
	withAuthorization(
		{ anyOf: ["os:read", "tedis:read", "settings:manage"] },
		"mcp:memory.read",
	),
);
const manageRules = authed.use(AUTHZ.osApprove);
const adminRules = authed.use(AUTHZ.osAdmin);

/** How many pending approvals one sweep considers. */
const APPLY_SWEEP_LIMIT = 200;

function queryDb(context: BaseContext) {
	return coreQueryDb(context.env);
}

function mapRule(row: OsApprovalRuleRow): OsApprovalRule {
	return {
		subject: row.subject,
		riskLevel: row.riskLevel,
		authorityKey: row.authorityKey,
		approverType: row.approverType,
		approverId: row.approverId,
		id: row.id,
		organizationId: row.organizationId,
		actionKind: row.actionKind,
		toolSlug: row.toolSlug,
		verb: row.verb,
		decision: row.decision,
		enabled: row.enabled,
		createdByKind: row.createdByKind,
		createdById: row.createdById,
		createdAt: row.createdAt,
		disabledAt: row.disabledAt,
		expiresAt: row.expiresAt,
		lastUsedAt: row.lastUsedAt,
	};
}

/** The expiry for a chosen duration from now; undefined keeps the stored one. */
function expiryFor(
	days: 1 | 7 | 30 | null | undefined,
	now: number,
): string | null | undefined {
	if (days === undefined) return undefined;
	return days === null ? null : new Date(now + days * 86_400_000).toISOString();
}

async function assertWorkPolicyAuthority(
	context: BaseContext,
	organizationId: string,
	subject: string,
) {
	if (subject === "runtime") return;
	if (context.authType === "user") {
		const membership = await verifiedActiveUserMembership(
			context,
			organizationId,
			"owner/admin",
		);
		if (
			membership?.status === "active" &&
			["owner", "admin"].includes(membership.role)
		)
			return;
	} else if (hasRequiredScope(context, "mcp:work.admin")) return;
	throw createError(
		ErrorCodes.FORBIDDEN,
		"Work approval policy requires organization owner/admin authority or mcp:work.admin",
	);
}

/** Keeps the organization policy readable in one complete read. */
async function assertEnabledRuleCapacity(
	db: ReturnType<typeof queryDb>,
	organizationId: string,
) {
	if (
		(await countEnabledOsApprovalRules(db, organizationId)) >=
		MAX_ENABLED_OS_APPROVAL_RULES
	)
		throw createReasonedError(
			ErrorCodes.CONFLICT,
			"approval_rule_limit_reached",
			`An organization can have at most ${MAX_ENABLED_OS_APPROVAL_RULES} enabled approval rules; disable or delete one first`,
		);
}

const createProcedure = manageRules.create
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const organizationId = context.organizationId;
		const db = queryDb(context);
		await assertWorkPolicyAuthority(context, organizationId, input.subject);
		if (input.decision === "require_approval")
			await requireActivePrincipal(db, {
				orgId: organizationId,
				type: input.approverType!,
				id: input.approverId!,
			});
		// Repeated clicks reuse only the exact standing scope.
		const existing =
			input.decision === "approve" && input.riskLevel === null
				? await findEnabledOsApprovalRuleByScope(db, organizationId, input)
				: (await getOrganizationApprovalPolicy(db, organizationId)).rules.find(
						(rule) =>
							rule.subject === input.subject &&
							rule.actionKind === input.actionKind &&
							rule.riskLevel === input.riskLevel &&
							rule.decision === input.decision &&
							rule.authorityKey === input.authorityKey &&
							rule.approverType === input.approverType &&
							rule.approverId === input.approverId &&
							rule.toolSlug === (input.toolSlug ?? null) &&
							rule.verb === (input.verb ?? null),
					);
		const expiresAt = expiryFor(input.expiresInDays, Date.now());
		if (existing) {
			// Saving the same scope again renews an expired rule or applies a
			// newly chosen duration; otherwise it returns the rule unchanged.
			const expired = !approvalRuleInForce(existing, new Date().toISOString());
			if (
				existing.decision !== "approve" ||
				(!expired && expiresAt === undefined)
			)
				return { rule: mapRule(existing) };
			const renewed = await setOsApprovalRuleEnabled(
				db,
				{ organizationId, ruleId: existing.id },
				true,
				expiresAt ?? null,
			);
			return { rule: mapRule(renewed ?? existing) };
		}
		await assertEnabledRuleCapacity(db, organizationId);
		const creator = resolveCreator(context);
		const row = await createOsApprovalRule(db, {
			id: crypto.randomUUID(),
			organizationId,
			actionKind: input.actionKind,
			toolSlug: input.toolSlug ?? null,
			verb: input.verb ?? null,
			subject: input.subject,
			riskLevel: input.riskLevel,
			decision: input.decision,
			authorityKey: input.authorityKey,
			approverType: input.approverType,
			approverId: input.approverId,
			enabled: true,
			expiresAt: expiresAt ?? null,
			createdByKind: creator.kind,
			createdById: creator.id,
			createdAt: new Date().toISOString(),
		});
		return { rule: mapRule(row) };
	});

const listProcedure = readRules.list
	.use(withOrg)
	.handler(async ({ context }) => {
		const organizationId = context.organizationId;
		const rows = await listOsApprovalRules(queryDb(context), organizationId);
		return { items: rows.map(mapRule) };
	});

const setEnabledProcedure = manageRules.setEnabled
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const organizationId = context.organizationId;
		const existing = await getOsApprovalRule(queryDb(context), {
			organizationId,
			ruleId: input.ruleId,
		});
		if (!existing)
			throw createError(ErrorCodes.NOT_FOUND, "Approval rule not found");
		await assertWorkPolicyAuthority(context, organizationId, existing.subject);
		if (input.expiresInDays !== undefined && existing.decision !== "approve")
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Only a standing approval can expire",
			);
		if (
			input.enabled &&
			!OrganizationApprovalRuleSchema.safeParse({ ...existing, enabled: true })
				.success
		)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"This approval rule cannot be enabled as stored; create a rule with an exact tool and verb",
			);
		if (input.enabled && existing.decision === "require_approval")
			await requireActivePrincipal(queryDb(context), {
				orgId: organizationId,
				type: existing.approverType!,
				id: existing.approverId!,
			});
		if (input.enabled && !existing.enabled)
			await assertEnabledRuleCapacity(queryDb(context), organizationId);
		const row = await setOsApprovalRuleEnabled(
			queryDb(context),
			{ organizationId, ruleId: input.ruleId },
			input.enabled,
			expiryFor(input.expiresInDays, Date.now()),
		);
		if (!row) {
			throw createError(ErrorCodes.NOT_FOUND, "Approval rule not found");
		}
		return { rule: mapRule(row) };
	});

const deleteProcedure = adminRules.delete
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const organizationId = context.organizationId;
		const row = await getOsApprovalRule(queryDb(context), {
			organizationId,
			ruleId: input.ruleId,
		});
		if (!row)
			throw createError(ErrorCodes.NOT_FOUND, "Approval rule not found");
		await assertWorkPolicyAuthority(context, organizationId, row.subject);
		if (row.enabled) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Disable the approval rule before permanently deleting it",
			);
		}
		const removed = await deleteOsApprovalRule(queryDb(context), {
			organizationId,
			ruleId: row.id,
		});
		if (!removed)
			throw createError(ErrorCodes.NOT_FOUND, "Approval rule not found");
		return { deleted: true as const };
	});

const applyProcedure = manageRules.apply
	.use(withOrg)
	.handler(async ({ context }) => {
		const organizationId = context.organizationId;

		const pending = await listApprovalRequests(context.db, {
			orgId: organizationId,
			status: "pending",
			limit: APPLY_SWEEP_LIMIT,
		});
		if (pending.data.length === 0) {
			return { resolved: 0, skipped: 0, ruleMatches: [] };
		}

		const { rules } = await getOrganizationApprovalPolicy(
			queryDb(context),
			organizationId,
		);
		if (rules.length === 0) {
			return { resolved: 0, skipped: 0, ruleMatches: [] };
		}

		// The canonical resolution procedure. Imported dynamically so the
		// approvalRules namespace does not eagerly evaluate the tedi-approvals →
		// kernel-runtime graph on requests that never sweep.
		const { tediApprovalsContractRouter } = await import("./tedi-approvals");

		const ruleMatches: OsApprovalRuleMatch[] = [];
		let skipped = 0;
		for (const approval of pending.data) {
			const rule = matchingApprovalRule(approval, rules);
			if (!rule) continue;
			try {
				// The SAME resolution path a human resolve uses — pending→resolved CAS,
				// audit event, Home tool-write settlement, learning signal — never a
				// parallel write. The resolver still enforces card-specific authority.
				await call(
					tediApprovalsContractRouter.resolve,
					{
						id: approval.id,
						status: "approved",
						resolution: rule.approvalReason,
					},
					{ context },
				);
			} catch (error) {
				// A card can be stale, already resolved, expired, or require a
				// different approver. Keep sweeping the remaining matches.
				if (
					error instanceof ORPCError &&
					(error.code === ErrorCodes.BAD_REQUEST ||
						error.code === ErrorCodes.CONFLICT ||
						error.code === ErrorCodes.FORBIDDEN)
				) {
					skipped++;
					continue;
				}
				throw error;
			}
			ruleMatches.push({ approvalId: approval.id, ruleId: rule.id });
			await recordRuleUse(queryDb(context), organizationId, rule.id);
		}

		return { resolved: ruleMatches.length, skipped, ruleMatches };
	});

export const osApprovalRulesContractRouter = rulesOs.router({
	create: createProcedure,
	list: listProcedure,
	setEnabled: setEnabledProcedure,
	delete: deleteProcedure,
	apply: applyProcedure,
});
