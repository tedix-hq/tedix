/**
 * Tedi Objectives Query Helpers
 * CRUD operations for tedi_objectives
 *
 * Used by the tedi-objectives router and Tedix OS UI.
 */

import {
	DEFAULT_STANDING_OBJECTIVE_GATE_CONFIG,
	type GateConfig,
} from "@tedix/api-contract/contracts/tedi-objectives";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { and, desc, eq, getColumns, sql } from "drizzle-orm";
import { coreTable } from "../core-store/client";
import {
	coreStore,
	epochTimestamp,
	jsonParameter,
} from "../core-store/dialect";
import type { DbQueryClient } from "../query-client";
import {
	type OrganizationPurposeCharter,
	organizationPurposeCharters as d1OrganizationPurposeCharters,
} from "../schema/organization-purpose";
import {
	type ObjectiveRiskLevel,
	type ObjectiveStatus,
	type ObjectiveType,
	type TediObjective,
	tediObjectives as d1TediObjectives,
} from "../schema/tedi-objectives";
import { auditWriteTable } from "./audit-delivery/tables";

// The column remains in storage until its historical values can be reviewed.
function objectiveColumns(db: DbQueryClient) {
	const { linkedDomains: _linkedDomains, ...columns } = getColumns(
		coreTable(db, d1TediObjectives),
	);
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
	const tediObjectives = coreTable(db, d1TediObjectives);
	const columns = objectiveColumns(db);
	const { limit = 50, offset = 0 } = options;

	const conditions: ReturnType<typeof eq>[] = [];
	if (options.orgId) {
		conditions.push(eq(tediObjectives.orgId, options.orgId));
	}
	if (options.tediId) {
		conditions.push(eq(tediObjectives.tediId, options.tediId));
	}
	if (options.status) {
		conditions.push(eq(tediObjectives.status, options.status));
	}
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
	const tediObjectives = coreTable(db, d1TediObjectives);
	const results = await db
		.select(objectiveColumns(db))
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

export async function readObjectiveGateConfig(
	db: DbQueryClient,
	orgId: string,
	id: string,
) {
	const objectives = coreTable(db, d1TediObjectives);
	const [row] = await db
		.select({
			snapshot: sql<string | null>`cast(${objectives.gateConfig} as text)`.as(
				"gate_snapshot",
			),
		})
		.from(objectives)
		.where(and(eq(objectives.orgId, orgId), eq(objectives.id, id)));
	return row;
}

export async function saveObjectiveGateProgress(
	db: DbQueryClient,
	input: {
		orgId: string;
		id: string;
		snapshot: string | null;
		gateConfig: GateConfig;
		updatedAt: string;
		graduation?: {
			rationaleRecordId: string;
			previousLevel: GateConfig["autonomyLevel"];
		};
	},
): Promise<boolean> {
	const objectives = coreTable(db, d1TediObjectives);
	const scope = and(
		eq(objectives.orgId, input.orgId),
		eq(objectives.id, input.id),
	);
	const update = db
		.update(objectives)
		.set({ gateConfig: input.gateConfig, updatedAt: input.updatedAt })
		.where(
			and(
				scope,
				sql`cast(${objectives.gateConfig} as text) is not distinct from ${input.snapshot}`,
			),
		)
		.returning({ id: objectives.id });
	if (!input.graduation) return (await update).length === 1;

	const auditTable = auditWriteTable(db);
	const event = {
		id: sql<string>`${crypto.randomUUID()}`.as("id"),
		organizationId: sql<string>`${input.orgId}`.as("organization_id"),
		actorId: sql<string>`'gate-graduation'`.as("actor_id"),
		actorType: sql<string>`'service'`.as("actor_type"),
		action: sql<string>`'tedi_objective.autonomy_graduated'`.as("action"),
		resourceType: sql<string>`'tedi_objective'`.as("resource_type"),
		resourceId: sql<string>`${input.id}`.as("resource_id"),
		metadata: jsonParameter(db, {
			rationaleRecordId: input.graduation.rationaleRecordId,
			previousLevel: input.graduation.previousLevel,
			newLevel: input.gateConfig.autonomyLevel,
		}).as("metadata"),
		timestamp: epochTimestamp(db, input.updatedAt).as("timestamp"),
	};

	if (coreStore(db) === "postgres") {
		const promoted = db
			.$with("promoted", { id: objectives.id })
			.as(update.getSQL());
		const audited = db
			.$with("audited", { id: auditTable.id })
			.as(
				db
					.insert(auditTable)
					.select(db.select(event).from(promoted))
					.returning({ id: auditTable.id })
					.getSQL(),
			);
		return (
			(
				await db
					.with(promoted, audited)
					.select({ id: audited.id })
					.from(audited)
			).length === 1
		);
	}

	// The audit insert runs only when this batch's immediately preceding CAS won.
	const audit = db.insert(auditTable).select(
		db
			.select(event)
			.from(objectives)
			.where(and(scope, sql`changes() = 1`)),
	);
	const [promoted] = await db.batch([update, audit]);
	return promoted.length === 1;
}

/** True for a missing or `{}` gate config (both mean "ungated"). */
function isEmptyGateConfig(
	gateConfig: Record<string, JsonValue> | undefined,
): boolean {
	return !gateConfig || Object.keys(gateConfig).length === 0;
}

export async function createObjective(
	db: DbQueryClient,
	data: CreateObjectiveParams,
): Promise<TediObjective> {
	const tediObjectives = coreTable(db, d1TediObjectives);
	const organizationPurposeCharters = coreTable(
		db,
		d1OrganizationPurposeCharters,
	);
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
		.returning(objectiveColumns(db));
	return results[0]!;
}

export async function updateObjective(
	db: DbQueryClient,
	id: string,
	params: UpdateObjectiveParams,
	orgId?: string,
): Promise<TediObjective | undefined> {
	const tediObjectives = coreTable(db, d1TediObjectives);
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
	if (params.completedAt !== undefined) set.completedAt = params.completedAt;

	const results = await db
		.update(tediObjectives)
		.set(set)
		.where(
			and(
				eq(tediObjectives.id, id),
				orgId === undefined ? undefined : eq(tediObjectives.orgId, orgId),
			),
		)
		.returning(objectiveColumns(db));
	return results[0];
}

export async function deleteObjective(
	db: DbQueryClient,
	id: string,
	retiredAt: string,
): Promise<boolean> {
	const tediObjectives = coreTable(db, d1TediObjectives);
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
		.returning(objectiveColumns(db));
	return results.length > 0;
}
