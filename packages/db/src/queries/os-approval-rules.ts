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
import { coreTable } from "../core-store/client";
import { anyIds, changedRows, coreStore } from "../core-store/dialect";
import type { DbQueryClient } from "../query-client";
import { aggregateScalarRows } from "../utils/select";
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

function buildOrganizationApprovalPolicyRows(
	db: DbQueryClient,
	organizationId: string | SQLWrapper,
) {
	const revisions = coreTable(db, d1OsApprovalPolicyRevisions);
	const rules = coreTable(db, d1OsApprovalRules);
	return db
		.select({
			revision: sql<number>`COALESCE(${revisions.revision},0)`.as(
				"policy_revision",
			),
			...getColumns(rules),
		})
		.from(sql`(SELECT 1) AS policy_snapshot`)
		.leftJoin(revisions, eq(revisions.organizationId, organizationId))
		.leftJoin(
			rules,
			and(
				eq(rules.organizationId, organizationId),
				coreStore(db) === "postgres"
					? sql`${rules.enabled}`
					: sql`${rules.enabled}=1`,
			),
		)
		.limit(1001);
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
		// D1 JSON aggregates return the stored integer for enabled.
		return [{ ...rule, enabled: Boolean(rule.enabled) } as OsApprovalRuleRow];
	});
	if (rules.length > 1000)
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
 * `disabled_at`; re-enabling clears it. A given `expiresAt` replaces the
 * rule's expiry, which is how an expired standing approval is renewed.
 */
export async function setOsApprovalRuleEnabled(
	db: DbQueryClient,
	params: OsApprovalRuleScopeParams,
	enabled: boolean,
	expiresAt?: string | null,
): Promise<OsApprovalRuleRow | undefined> {
	const osApprovalRules = coreTable(db, d1OsApprovalRules);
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
	const osApprovalRules = coreTable(db, d1OsApprovalRules);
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
