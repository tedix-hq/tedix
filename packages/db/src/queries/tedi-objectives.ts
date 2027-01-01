/**
 * Tedi Objectives Query Helpers
 * CRUD operations for tedi_objectives
 *
 * Used by the tedi-objectives router and Tedix OS UI.
 */

import { DEFAULT_STANDING_OBJECTIVE_GATE_CONFIG } from "@tedix/api-contract/contracts/tedi-objectives";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { GoalMetric } from "@tedix/api-contract/schemas/goal-metric";
import { and, desc, eq, getColumns, ne, sql } from "drizzle-orm";
import type { DbQueryClient } from "../query-client";
import type { OrganizationPurposeCharter } from "../schema/organization-purpose";
import type {
	ObjectiveRiskLevel,
	ObjectiveStatus,
	ObjectiveType,
} from "../schema/tedi-objectives";
import {
	isEmptyGateConfig,
	readObjectiveGateConfig as readGateConfig,
	saveObjectiveGateProgress as saveGateProgress,
} from "./tedi-objective-gates";
import { organizationPurposeCharters } from "../schema-pg/tables/organizations";
import { tediObjectives } from "../schema-pg/tables/tedis";

type TediObjective = Omit<typeof tediObjectives.$inferSelect, "linkedDomains">;

// Preserve the existing objective query imports for callers.
export const readObjectiveGateConfig = readGateConfig;
export const saveObjectiveGateProgress = saveGateProgress;

// The column remains in storage until its historical values can be reviewed.
function objectiveColumns() {
	const { linkedDomains: _linkedDomains, ...columns } =
		getColumns(tediObjectives);
	return columns;
}

// ============================================================================
// Types — Objectives
// ============================================================================

type ObjectiveOwner = Pick<
	TediObjective,
	"accountableOwnerType" | "accountableOwnerId"
>;

export type CreateObjectiveParams = {
	id: string;
	orgId: string;
	purposeCharterId?: string | null;
	title: string;
	description?: string;
	approach?: string;
	successCriteria?: string;
	constraints?: string;
	type: ObjectiveType;
	riskLevel?: ObjectiveRiskLevel;
	priority?: number;
	gateConfig?: Record<string, JsonValue>;
	budgetConfig?: Record<string, JsonValue>;
	createdAt: string;
} & (
	| ({ tediId?: string } & ObjectiveOwner)
	| { tediId: string; accountableOwnerType?: never; accountableOwnerId?: never }
);

export interface ListObjectivesOptions {
	orgId?: string;
	tediId?: string;
	status?: ObjectiveStatus;
	type?: ObjectiveType;
	riskLevel?: ObjectiveRiskLevel;
	limit?: number;
	offset?: number;
}

export interface UpdateObjectiveParams {
	owner?: ObjectiveOwner;
	purposeCharterId?: string | null;
	title?: string;
	description?: string;
	approach?: string;
	successCriteria?: string;
	constraints?: string;
	status?: ObjectiveStatus;
	riskLevel?: ObjectiveRiskLevel;
	priority?: number;
	gateConfig?: Record<string, JsonValue>;
	budgetConfig?: Record<string, JsonValue>;
	progress?: Record<string, JsonValue>;
	metricWrite?: { expectedRevision: string | null; metric: GoalMetric };
	updatedAt: string;
	completedAt?: string;
}

// ============================================================================
// Objectives — Read
// ============================================================================

export async function listObjectives(
	db: DbQueryClient,
	options: ListObjectivesOptions,
): Promise<{ data: TediObjective[]; total: number }> {
	const columns = objectiveColumns();
	const { limit = 50, offset = 0 } = options;

	const conditions: ReturnType<typeof eq>[] = [];
	if (options.orgId) {
		conditions.push(eq(tediObjectives.orgId, options.orgId));
	}
	if (options.tediId) {
		conditions.push(eq(tediObjectives.tediId, options.tediId));
	}
	// Deleting a goal retires it as failed. It leaves every list, and stays
	// readable by id or by asking for that status.
	conditions.push(
		options.status
			? eq(tediObjectives.status, options.status)
			: ne(tediObjectives.status, "failed"),
	);
	if (options.type) {
		conditions.push(eq(tediObjectives.type, options.type));
	}
	if (options.riskLevel) {
		conditions.push(eq(tediObjectives.riskLevel, options.riskLevel));
	}

	const whereClause = and(...conditions);

	const data = await db
		.select(columns)
		.from(tediObjectives)
		.where(whereClause)
		.orderBy(
			tediObjectives.priority,
			desc(tediObjectives.createdAt),
			tediObjectives.id,
		)
		.limit(limit)
		.offset(offset);

	const total = await db.$count(tediObjectives, whereClause);

	return { data, total };
}

export async function getObjectiveById(
	db: DbQueryClient,
	id: string,
	orgId?: string,
): Promise<TediObjective | undefined> {
	const results = await db
		.select(objectiveColumns())
		.from(tediObjectives)
		.where(
			and(
				eq(tediObjectives.id, id),
				orgId === undefined ? undefined : eq(tediObjectives.orgId, orgId),
			),
		);
	return results[0];
}

// ============================================================================
// Objectives — Write
// ============================================================================

export async function createObjective(
	db: DbQueryClient,
	data: CreateObjectiveParams,
): Promise<TediObjective> {
	// WS6 gate↔objective coupling: standing objectives are gated by default.
	// An explicit gateConfig always wins; an omitted/empty one gets the
	// first_n(3) default so processGateGraduation governs real work.
	const gateConfig =
		data.type === "standing" && isEmptyGateConfig(data.gateConfig)
			? { ...DEFAULT_STANDING_OBJECTIVE_GATE_CONFIG }
			: (data.gateConfig ?? {});
	let purposeCharter: OrganizationPurposeCharter | undefined;
	if (data.purposeCharterId) {
		const rows = await db
			.select()
			.from(organizationPurposeCharters)
			.where(
				and(
					eq(organizationPurposeCharters.id, data.purposeCharterId),
					eq(organizationPurposeCharters.orgId, data.orgId),
				),
			)
			.limit(1);
		purposeCharter = rows[0];
		if (!purposeCharter) {
			throw new Error("Purpose Charter is outside the objective organization");
		}
	} else {
		const rows = await db
			.select()
			.from(organizationPurposeCharters)
			.where(
				and(
					eq(organizationPurposeCharters.orgId, data.orgId),
					eq(organizationPurposeCharters.status, "active"),
				),
			)
			.limit(1);
		purposeCharter = rows[0];
	}
	const results = await db
		.insert(tediObjectives)
		.values({
			id: data.id,
			tediId: data.tediId ?? null,
			accountableOwnerType: data.accountableOwnerType ?? "tedi",
			accountableOwnerId: data.accountableOwnerId ?? data.tediId,
			orgId: data.orgId,
			purposeCharterId: purposeCharter?.id ?? null,
			title: data.title,
			description: data.description ?? null,
			approach: data.approach ?? null,
			successCriteria: data.successCriteria ?? null,
			constraints: data.constraints ?? null,
			type: data.type,
			riskLevel: data.riskLevel ?? "medium",
			priority: data.priority ?? 0,
			gateConfig,
			budgetConfig: data.budgetConfig ?? {},
			createdAt: data.createdAt,
		})
		.returning(objectiveColumns());
	return results[0]!;
}

export async function updateObjective(
	db: DbQueryClient,
	id: string,
	params: UpdateObjectiveParams,
	orgId?: string,
): Promise<TediObjective | undefined> {
	const set: Record<string, unknown> = { updatedAt: params.updatedAt };
	if (params.owner) {
		set.accountableOwnerType = params.owner.accountableOwnerType;
		set.accountableOwnerId = params.owner.accountableOwnerId;
	}
	if (params.purposeCharterId !== undefined) {
		set.purposeCharterId = params.purposeCharterId;
	}
	if (params.title !== undefined) set.title = params.title;
	if (params.description !== undefined) set.description = params.description;
	if (params.approach !== undefined) set.approach = params.approach;
	if (params.successCriteria !== undefined) {
		set.successCriteria = params.successCriteria;
	}
	if (params.constraints !== undefined) set.constraints = params.constraints;
	if (params.status !== undefined) set.status = params.status;
	if (params.riskLevel !== undefined) set.riskLevel = params.riskLevel;
	if (params.priority !== undefined) set.priority = params.priority;
	if (params.gateConfig !== undefined) set.gateConfig = params.gateConfig;
	if (params.budgetConfig !== undefined) set.budgetConfig = params.budgetConfig;
	if (params.progress !== undefined) set.progress = params.progress;
	if (params.metricWrite) set.metric = params.metricWrite.metric;
	if (params.completedAt !== undefined) set.completedAt = params.completedAt;

	const results = await db
		.update(tediObjectives)
		.set(set)
		.where(
			and(
				eq(tediObjectives.id, id),
				orgId === undefined ? undefined : eq(tediObjectives.orgId, orgId),
				params.metricWrite
					? and(
							ne(tediObjectives.status, "failed"),
							sql`${tediObjectives.metric} ->> 'revision' IS NOT DISTINCT FROM ${params.metricWrite.expectedRevision}::text`,
						)
					: undefined,
			),
		)
		.returning(objectiveColumns());
	return results[0];
}

export async function deleteObjective(
	db: DbQueryClient,
	id: string,
	retiredAt: string,
): Promise<boolean> {
	// Objectives are audit/purpose anchors. A hard delete would invoke legacy
	// ON DELETE SET NULL references and turn objective-class Work Items into
	// invalid, purpose-less rows. Preserve the anchor and retire it instead.
	const results = await db
		.update(tediObjectives)
		.set({
			status: "failed",
			updatedAt: retiredAt,
			completedAt: retiredAt,
		})
		.where(eq(tediObjectives.id, id))
		.returning(objectiveColumns());
	return results.length > 0;
}
