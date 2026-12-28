import {
	graphProjectionOutbox,
	graphProjectionReadiness,
} from "../../schema-pg/tables/memory";
import {
	and,
	asc,
	eq,
	gt,
	inArray,
	isNotNull,
	isNull,
	lte,
	notExists,
	or,
	sql,
} from "drizzle-orm";
import type { DbClient } from "../../client";
import type {
	GraphProjectionReadinessState,
	GraphProjectionRepairPhase,
} from "../../schema/graph-projection";

export type GraphProjectionReadState = {
	state: GraphProjectionReadinessState;
	reason: string | null;
	persistedWatermark: number;
	gdsWatermark: number;
	projectionEpoch: string | null;
	gdsEpoch: string | null;
	nodeMismatchCount: number | null;
	edgeMismatchCount: number | null;
	lifecycleMismatchCount: number | null;
	repairId: string | null;
	repairPhase: GraphProjectionRepairPhase | null;
	repairCursor: string | null;
	repairHighWater: number | null;
	repairStartedAt: string | null;
	lastCertifiedAt: string | null;
};

export async function getGraphProjectionReadState(
	db: DbClient,
	organizationId: string,
): Promise<GraphProjectionReadState | null> {
	const [row] = await db
		.select({
			state: graphProjectionReadiness.state,
			reason: graphProjectionReadiness.reason,
			persistedWatermark: graphProjectionReadiness.persistedWatermark,
			gdsWatermark: graphProjectionReadiness.gdsWatermark,
			projectionEpoch: graphProjectionReadiness.projectionEpoch,
			gdsEpoch: graphProjectionReadiness.gdsEpoch,
			nodeMismatchCount: graphProjectionReadiness.nodeMismatchCount,
			edgeMismatchCount: graphProjectionReadiness.edgeMismatchCount,
			lifecycleMismatchCount: graphProjectionReadiness.lifecycleMismatchCount,
			repairId: graphProjectionReadiness.repairId,
			repairPhase: graphProjectionReadiness.repairPhase,
			repairCursor: graphProjectionReadiness.repairCursor,
			repairHighWater: graphProjectionReadiness.repairHighWater,
			repairStartedAt: graphProjectionReadiness.repairStartedAt,
			lastCertifiedAt: graphProjectionReadiness.lastCertifiedAt,
		})
		.from(graphProjectionReadiness)
		.where(eq(graphProjectionReadiness.organizationId, organizationId))
		.limit(1);
	return row ?? null;
}

/**
 * Update projection admission state without rotating the active projection
 * generation unless the caller explicitly supplies a new `projectionEpoch`.
 */
export async function setGraphProjectionReadiness(
	db: DbClient,
	input: {
		organizationId: string;
		state: GraphProjectionReadinessState;
		reason?: string | null;
		projectionEpoch?: string | null;
		persistedWatermark?: number;
		gdsWatermark?: number;
		gdsEpoch?: string | null;
		nodeMismatchCount?: number | null;
		edgeMismatchCount?: number | null;
		lifecycleMismatchCount?: number | null;
		repairId?: string | null;
		repairPhase?: GraphProjectionRepairPhase | null;
		repairCursor?: string | null;
		repairHighWater?: number | null;
		repairStartedAt?: string | null;
		certified?: boolean;
	},
): Promise<void> {
	const now = new Date().toISOString();
	await db
		.insert(graphProjectionReadiness)
		.values({
			organizationId: input.organizationId,
			state: input.state,
			reason: input.reason ?? null,
			projectionEpoch: input.projectionEpoch,
			persistedWatermark: input.persistedWatermark ?? 0,
			gdsWatermark: input.gdsWatermark ?? 0,
			gdsEpoch: input.gdsEpoch,
			nodeMismatchCount: input.nodeMismatchCount,
			edgeMismatchCount: input.edgeMismatchCount,
			lifecycleMismatchCount: input.lifecycleMismatchCount,
			repairId: input.repairId,
			repairPhase: input.repairPhase,
			repairCursor: input.repairCursor,
			repairHighWater: input.repairHighWater,
			repairStartedAt: input.repairStartedAt,
			lastCertifiedAt: input.certified ? now : undefined,
			updatedAt: now,
		})
		.onConflictDoUpdate({
			target: graphProjectionReadiness.organizationId,
			set: {
				state: input.state,
				reason: input.reason ?? null,
				...(input.projectionEpoch !== undefined
					? { projectionEpoch: input.projectionEpoch }
					: {}),
				...(input.persistedWatermark !== undefined
					? { persistedWatermark: input.persistedWatermark }
					: {}),
				...(input.gdsWatermark !== undefined
					? { gdsWatermark: input.gdsWatermark }
					: {}),
				...(input.gdsEpoch !== undefined ? { gdsEpoch: input.gdsEpoch } : {}),
				...(input.nodeMismatchCount !== undefined
					? { nodeMismatchCount: input.nodeMismatchCount }
					: {}),
				...(input.edgeMismatchCount !== undefined
					? { edgeMismatchCount: input.edgeMismatchCount }
					: {}),
				...(input.lifecycleMismatchCount !== undefined
					? { lifecycleMismatchCount: input.lifecycleMismatchCount }
					: {}),
				...(input.repairId !== undefined ? { repairId: input.repairId } : {}),
				...(input.repairPhase !== undefined
					? { repairPhase: input.repairPhase }
					: {}),
				...(input.repairCursor !== undefined
					? { repairCursor: input.repairCursor }
					: {}),
				...(input.repairHighWater !== undefined
					? { repairHighWater: input.repairHighWater }
					: {}),
				...(input.repairStartedAt !== undefined
					? { repairStartedAt: input.repairStartedAt }
					: {}),
				...(input.certified ? { lastCertifiedAt: now } : {}),
				updatedAt: now,
			},
		});
}

/**
 * Withdraw the GDS stamp before a refresh changes the GDS results. The state
 * stays as it is: updates may be waiting, and their mark must survive.
 */
export async function clearGraphProjectionGdsStamp(
	db: DbClient,
	organizationId: string,
): Promise<void> {
	await db
		.update(graphProjectionReadiness)
		.set({
			gdsWatermark: 0,
			gdsEpoch: null,
			updatedAt: new Date().toISOString(),
		})
		.where(eq(graphProjectionReadiness.organizationId, organizationId));
}

/**
 * Quiet projections are periodically re-certified even when no outbox event
 * is pending. Baseline-complete degraded/catching-up rows are also retried
 * after a cooldown so one transient Neo4j read failure cannot strand a tenant.
 */
export async function listGraphProjectionCertificationOrganizations(
	db: DbClient,
	certifiedBefore: string,
	retryBefore: string,
	limit = 5,
): Promise<string[]> {
	const rows = await db
		.select({ organizationId: graphProjectionReadiness.organizationId })
		.from(graphProjectionReadiness)
		.where(
			and(
				eq(graphProjectionReadiness.repairPhase, "complete"),
				isNotNull(graphProjectionReadiness.repairHighWater),
				or(
					and(
						eq(graphProjectionReadiness.state, "ready"),
						or(
							isNull(graphProjectionReadiness.lastCertifiedAt),
							lte(graphProjectionReadiness.lastCertifiedAt, certifiedBefore),
						),
					),
					and(
						inArray(graphProjectionReadiness.state, [
							"catching_up",
							"degraded",
						]),
						lte(graphProjectionReadiness.updatedAt, retryBefore),
					),
				),
			),
		)
		.orderBy(
			sql`${graphProjectionReadiness.lastCertifiedAt} ASC NULLS FIRST`,
			asc(graphProjectionReadiness.organizationId),
		)
		.limit(Math.max(1, Math.min(100, Math.trunc(limit))));
	return rows.map((row) => row.organizationId);
}

/**
 * Final readiness CAS: readiness may become ready only if no newer outbox row
 * arrived after certification. The single UPDATE...NOT EXISTS...RETURNING
 * statement is the atomic fence.
 */
export async function confirmGraphProjectionReadyWithoutBacklog(
	db: DbClient,
	input: {
		organizationId: string;
		projectionEpoch: string;
		persistedWatermark: number;
		updatedAt: string;
	},
): Promise<boolean> {
	const [row] = await db
		.update(graphProjectionReadiness)
		.set({
			state: "ready",
			reason: null,
			projectionEpoch: input.projectionEpoch,
			persistedWatermark: input.persistedWatermark,
			updatedAt: input.updatedAt,
		})
		.where(
			and(
				eq(graphProjectionReadiness.organizationId, input.organizationId),
				eq(graphProjectionReadiness.state, "ready"),
				eq(graphProjectionReadiness.projectionEpoch, input.projectionEpoch),
				notExists(
					db
						.select({ one: sql`1` })
						.from(graphProjectionOutbox)
						.where(
							and(
								eq(graphProjectionOutbox.organizationId, input.organizationId),
								gt(graphProjectionOutbox.sequence, input.persistedWatermark),
							),
						),
				),
			),
		)
		.returning({ state: graphProjectionReadiness.state });
	return row?.state === "ready";
}
