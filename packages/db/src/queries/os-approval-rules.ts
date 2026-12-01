import { and, desc, eq, isNull, sql, type SQLWrapper } from "drizzle-orm";
import { OrganizationApprovalRuleSchema } from "@tedix/api-contract/schemas/organization-approval-policy";
import {
	evaluateOrganizationApprovalPolicy,
	organizationApprovalRisk,
	type OrganizationApprovalPolicy,
} from "@tedix/api-contract/utils/organization-approval-policy";
import { coreTable } from "../core-store/client";
import { anyIds, changedRows } from "../core-store/dialect";
import type { DbQueryClient } from "../query-client";
import { prefixedColumns } from "../utils/select";
import {
	type NewOsApprovalRuleRow,
	type OsApprovalRuleRow,
	osApprovalRules as d1OsApprovalRules,
	osApprovalPolicyRevisions as d1OsApprovalPolicyRevisions,
} from "../schema/os-approval-rules";

function bumpPolicyRevision(db: DbQueryClient, organizationId: string) {
	const revisions = coreTable(db, d1OsApprovalPolicyRevisions);
	return db
		.insert(revisions)
		.values({ organizationId, revision: 1 })
		.onConflictDoUpdate({
			target: revisions.organizationId,
			set: { revision: sql`${revisions.revision}+1` },
		});
}

export function approvalPolicyRevisionFence(
	db: DbQueryClient,
	organizationId: string | SQLWrapper,
	revision: number | SQLWrapper,
) {
	const revisions = coreTable(db, d1OsApprovalPolicyRevisions);
	return sql`COALESCE((SELECT ${revisions.revision} FROM ${revisions} WHERE ${revisions.organizationId}=${organizationId}),0)=${revision}`;
}

/** One statement reads rules and revision together; overflow never becomes an empty policy. */
export async function getOrganizationApprovalPolicy(
	db: DbQueryClient,
	organizationId: string,
): Promise<
	Omit<OrganizationApprovalPolicy, "rules"> & { rules: OsApprovalRuleRow[] }
> {
	const revisions = coreTable(db, d1OsApprovalPolicyRevisions);
	const rules = coreTable(db, d1OsApprovalRules);
	const snapshot = await db
		.select({
			revision: sql<number>`COALESCE(${revisions.revision},0)`
				.mapWith(Number)
				.as("policy_revision"),
			rule: prefixedColumns(rules, "approval_rule"),
		})
		.from(sql`(SELECT 1) AS policy_snapshot`)
		.leftJoin(revisions, eq(revisions.organizationId, organizationId))
		.leftJoin(
			rules,
			and(eq(rules.organizationId, organizationId), eq(rules.enabled, true)),
		)
		.limit(1001);
	const rows = snapshot.flatMap((row) => (row.rule?.id ? [row.rule] : []));
	if (rows.length > 1000)
		throw new Error("Approval policy exceeds the complete-read limit");
	for (const row of rows) OrganizationApprovalRuleSchema.parse(row);
	return {
		organizationId,
		revision: snapshot[0]?.revision ?? 0,
		rules: rows,
	};
}

export interface OsApprovalRuleScopeParams {
	organizationId: string;
	ruleId: string;
}

export function evaluateRuntimeApprovalPolicy(
	policy: OrganizationApprovalPolicy,
	approval: {
		orgId: string;
		actionType: string;
		payload: Record<string, unknown>;
	},
) {
	const { payload } = approval;
	const tool = typeof payload.toolName === "string" ? payload.toolName : null;
	const app = typeof payload.appSlug === "string" ? payload.appSlug : null;
	const verb =
		typeof payload.verb === "string"
			? payload.verb
			: tool
					?.replace(/([a-z])([A-Z])/g, "$1_$2")
					.toLowerCase()
					.split(/[^a-z0-9]+/)[0];
	return evaluateOrganizationApprovalPolicy({
		policy,
		organizationId: approval.orgId,
		subject: "runtime",
		actionKind: approval.actionType,
		riskLevel: organizationApprovalRisk(payload.riskTier),
		toolSlug: app && tool ? `${app}.${tool}` : null,
		verb,
	});
}

export interface ListOsApprovalRulesOptions {
	limit?: number;
}

export async function createOsApprovalRule(
	db: DbQueryClient,
	rule: NewOsApprovalRuleRow,
): Promise<OsApprovalRuleRow> {
	const osApprovalRules = coreTable(db, d1OsApprovalRules);
	OrganizationApprovalRuleSchema.parse({
		subject: "runtime",
		riskLevel: null,
		authorityKey: null,
		approverType: null,
		approverId: null,
		toolSlug: null,
		verb: null,
		decision: "approve",
		enabled: true,
		...rule,
	});
	const [rows] = await db.batch([
		db.insert(osApprovalRules).values(rule).returning(),
		bumpPolicyRevision(db, rule.organizationId),
	]);
	const row = rows[0];
	if (!row) {
		throw new Error("OS approval rule insert returned no row");
	}
	return row;
}

/** Reuse only the same scope; a broad kind rule cannot mask a tool rule. */
export async function findEnabledOsApprovalRuleByScope(
	db: DbQueryClient,
	organizationId: string,
	scope: { actionKind: string; toolSlug?: string; verb?: string },
): Promise<OsApprovalRuleRow | undefined> {
	const osApprovalRules = coreTable(db, d1OsApprovalRules);
	const [row] = await db
		.select()
		.from(osApprovalRules)
		.where(
			and(
				eq(osApprovalRules.organizationId, organizationId),
				eq(osApprovalRules.enabled, true),
				eq(osApprovalRules.actionKind, scope.actionKind),
				eq(osApprovalRules.subject, "runtime"),
				eq(osApprovalRules.decision, "approve"),
				isNull(osApprovalRules.riskLevel),
				scope.toolSlug == null
					? isNull(osApprovalRules.toolSlug)
					: eq(osApprovalRules.toolSlug, scope.toolSlug),
				scope.verb == null
					? isNull(osApprovalRules.verb)
					: eq(osApprovalRules.verb, scope.verb),
			),
		)
		.orderBy(desc(osApprovalRules.createdAt), desc(osApprovalRules.id))
		.limit(1);
	return row;
}

export async function listOsApprovalRules(
	db: DbQueryClient,
	organizationId: string,
	options: ListOsApprovalRulesOptions = {},
): Promise<OsApprovalRuleRow[]> {
	const osApprovalRules = coreTable(db, d1OsApprovalRules);
	return db
		.select()
		.from(osApprovalRules)
		.where(eq(osApprovalRules.organizationId, organizationId))
		.orderBy(desc(osApprovalRules.createdAt), desc(osApprovalRules.id))
		.limit(Math.min(Math.max(options.limit ?? 200, 1), 500));
}

export async function getOsApprovalRule(
	db: DbQueryClient,
	params: OsApprovalRuleScopeParams,
): Promise<OsApprovalRuleRow | undefined> {
	const osApprovalRules = coreTable(db, d1OsApprovalRules);
	const [row] = await db
		.select()
		.from(osApprovalRules)
		.where(
			and(
				eq(osApprovalRules.organizationId, params.organizationId),
				eq(osApprovalRules.id, params.ruleId),
			),
		)
		.limit(1);
	return row;
}

/**
 * Enable or disable a rule inside its organization. Disabling stamps
 * `disabled_at`; re-enabling clears it.
 */
export async function setOsApprovalRuleEnabled(
	db: DbQueryClient,
	params: OsApprovalRuleScopeParams,
	enabled: boolean,
): Promise<OsApprovalRuleRow | undefined> {
	const osApprovalRules = coreTable(db, d1OsApprovalRules);
	const update = db
		.update(osApprovalRules)
		.set({
			enabled,
			disabledAt: enabled ? null : new Date().toISOString(),
		})
		.where(
			and(
				eq(osApprovalRules.organizationId, params.organizationId),
				eq(osApprovalRules.id, params.ruleId),
			),
		)
		.returning();
	const [rows] = await db.batch([
		update,
		bumpPolicyRevision(db, params.organizationId),
	]);
	return rows[0];
}

export async function deleteOsApprovalRule(
	db: DbQueryClient,
	params: OsApprovalRuleScopeParams,
): Promise<boolean> {
	const osApprovalRules = coreTable(db, d1OsApprovalRules);
	const remove = db
		.delete(osApprovalRules)
		.where(
			and(
				eq(osApprovalRules.organizationId, params.organizationId),
				eq(osApprovalRules.id, params.ruleId),
			),
		)
		.returning({ id: osApprovalRules.id });
	const [result] = await db.batch([
		remove,
		bumpPolicyRevision(db, params.organizationId),
	]);
	return changedRows(result) > 0;
}

/**
 * The enabled rules matching any of the given action kinds — the sweep's
 * match set. One bound set keeps both stores under their parameter limits.
 */
export async function findEnabledOsApprovalRulesByKind(
	db: DbQueryClient,
	organizationId: string,
	kinds: readonly string[],
): Promise<OsApprovalRuleRow[]> {
	const osApprovalRules = coreTable(db, d1OsApprovalRules);
	const unique = [...new Set(kinds)];
	if (unique.length === 0) return [];
	return db
		.select()
		.from(osApprovalRules)
		.where(
			and(
				eq(osApprovalRules.organizationId, organizationId),
				eq(osApprovalRules.enabled, true),
				anyIds(db, osApprovalRules.actionKind, unique),
			),
		)
		.orderBy(desc(osApprovalRules.createdAt), desc(osApprovalRules.id));
}
