import {
	and,
	desc,
	eq,
	getColumns,
	isNull,
	lt,
	or,
	sql,
	type SQLWrapper,
} from "drizzle-orm";
import { OrganizationApprovalRuleSchema } from "@tedix/api-contract/schemas/organization-approval-policy";
import {
	evaluateOrganizationApprovalPolicy,
	organizationApprovalRisk,
	type OrganizationApprovalPolicy,
} from "@tedix/api-contract/utils/organization-approval-policy";
import type { DbQueryClient } from "../query-client";
import { aggregateScalarRows } from "../utils/select";
import {
	osApprovalPolicyRevisions,
	osApprovalRules,
} from "../schema-pg/tables/os-apps";
import type {
	NewOsApprovalRuleRow,
	OsApprovalRuleRow,
} from "../schema/os-approval-rules";

/** The policy is read whole; more enabled rules than this cannot be decoded. */
export const MAX_ENABLED_OS_APPROVAL_RULES = 1000;

function bumpPolicyRevision(db: DbQueryClient, organizationId: string) {
	return db
		.insert(osApprovalPolicyRevisions)
		.values({ organizationId, revision: 1 })
		.onConflictDoUpdate({
			target: osApprovalPolicyRevisions.organizationId,
			set: { revision: sql`${osApprovalPolicyRevisions.revision}+1` },
		});
}

export function approvalPolicyRevisionFence(
	db: DbQueryClient,
	organizationId: string | SQLWrapper,
	revision: number | SQLWrapper,
) {
	return sql`COALESCE((SELECT ${osApprovalPolicyRevisions.revision} FROM ${osApprovalPolicyRevisions} WHERE ${osApprovalPolicyRevisions.organizationId}=${organizationId}),0)=${revision}`;
}

export function buildOrganizationApprovalPolicyRows(
	db: DbQueryClient,
	organizationId: string | SQLWrapper,
) {
	return db
		.select({
			revision:
				sql<number>`COALESCE(${osApprovalPolicyRevisions.revision},0)`.as(
					"policy_revision",
				),
			...getColumns(osApprovalRules),
		})
		.from(sql`(SELECT 1) AS policy_snapshot`)
		.leftJoin(
			osApprovalPolicyRevisions,
			eq(osApprovalPolicyRevisions.organizationId, organizationId),
		)
		.leftJoin(
			osApprovalRules,
			and(
				eq(osApprovalRules.organizationId, organizationId),
				sql`${osApprovalRules.enabled}`,
			),
		)
		.limit(MAX_ENABLED_OS_APPROVAL_RULES + 1);
}

type ApprovalPolicyRow = Awaited<
	ReturnType<typeof buildOrganizationApprovalPolicyRows>
>[number];

export function selectOrganizationApprovalPolicyRows(
	db: DbQueryClient,
	organizationId: string | SQLWrapper,
) {
	return aggregateScalarRows(
		db,
		buildOrganizationApprovalPolicyRows(db, organizationId),
		"organization_policy",
	);
}

export function decodeOrganizationApprovalPolicy(
	organizationId: string,
	snapshot: ApprovalPolicyRow[],
): Omit<OrganizationApprovalPolicy, "rules"> & { rules: OsApprovalRuleRow[] } {
	const rules = snapshot.flatMap(({ revision: _revision, ...rule }) => {
		// A nonempty ID means the left join found the stored rule.
		if (!rule.id) return [];
		return [rule as OsApprovalRuleRow];
	});
	if (rules.length > MAX_ENABLED_OS_APPROVAL_RULES)
		throw new Error("Approval policy exceeds the complete-read limit");
	for (const rule of rules) OrganizationApprovalRuleSchema.parse(rule);
	return {
		organizationId,
		revision: Number(snapshot[0]?.revision ?? 0),
		rules,
	};
}

/** One statement reads rules and revision together; overflow never becomes an empty policy. */
export async function getOrganizationApprovalPolicy(
	db: DbQueryClient,
	organizationId: string,
) {
	return decodeOrganizationApprovalPolicy(
		organizationId,
		await buildOrganizationApprovalPolicyRows(db, organizationId),
	);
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
	now?: string,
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
		now,
	});
}

export interface ListOsApprovalRulesOptions {
	limit?: number;
}

export async function createOsApprovalRule(
	db: DbQueryClient,
	rule: NewOsApprovalRuleRow,
): Promise<OsApprovalRuleRow> {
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

export async function countEnabledOsApprovalRules(
	db: DbQueryClient,
	organizationId: string,
): Promise<number> {
	const [row] = await db
		.select({ total: sql<number>`count(*)`.mapWith(Number) })
		.from(osApprovalRules)
		.where(
			and(
				eq(osApprovalRules.organizationId, organizationId),
				eq(osApprovalRules.enabled, true),
			),
		);
	return row?.total ?? 0;
}

/** Reuse only the same scope; a broad kind rule cannot mask a tool rule. */
export async function findEnabledOsApprovalRuleByScope(
	db: DbQueryClient,
	organizationId: string,
	scope: { actionKind: string; toolSlug?: string; verb?: string },
): Promise<OsApprovalRuleRow | undefined> {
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
 * `disabled_at`; re-enabling clears it. A given `expiresAt` replaces the
 * rule's expiry, which is how an expired standing approval is renewed.
 */
export async function setOsApprovalRuleEnabled(
	db: DbQueryClient,
	params: OsApprovalRuleScopeParams,
	enabled: boolean,
	expiresAt?: string | null,
): Promise<OsApprovalRuleRow | undefined> {
	const update = db
		.update(osApprovalRules)
		.set({
			enabled,
			disabledAt: enabled ? null : new Date().toISOString(),
			...(expiresAt === undefined ? {} : { expiresAt }),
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

/**
 * Record that a standing approval just approved a request. Not a policy
 * change, so the policy revision stays put; an older time never overwrites a newer one.
 */
export async function recordOsApprovalRuleUse(
	db: DbQueryClient,
	params: OsApprovalRuleScopeParams & { usedAt: string },
): Promise<void> {
	await db
		.update(osApprovalRules)
		.set({ lastUsedAt: params.usedAt })
		.where(
			and(
				eq(osApprovalRules.organizationId, params.organizationId),
				eq(osApprovalRules.id, params.ruleId),
				or(
					isNull(osApprovalRules.lastUsedAt),
					lt(osApprovalRules.lastUsedAt, params.usedAt),
				),
			),
		);
}

export async function deleteOsApprovalRule(
	db: DbQueryClient,
	params: OsApprovalRuleScopeParams,
): Promise<boolean> {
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
	return result.length > 0;
}
