import type { GateConfig } from "@tedix/api-contract/contracts/tedi-objectives";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { and, eq, sql } from "drizzle-orm";
import type { DbQueryClient } from "../query-client";
import { auditWriteTable } from "./audit-delivery/tables";
import { epochTimestamp, jsonParameter } from "../core-store/pg-sql";
import { tediObjectives } from "../schema-pg/tables/tedis";

export async function readObjectiveGateConfig(
	db: DbQueryClient,
	orgId: string,
	id: string,
) {
	const [row] = await db
		.select({
			snapshot: sql<
				string | null
			>`cast(${tediObjectives.gateConfig} as text)`.as("gate_snapshot"),
		})
		.from(tediObjectives)
		.where(and(eq(tediObjectives.orgId, orgId), eq(tediObjectives.id, id)));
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
	const scope = and(
		eq(tediObjectives.orgId, input.orgId),
		eq(tediObjectives.id, input.id),
	);
	const update = db
		.update(tediObjectives)
		.set({ gateConfig: input.gateConfig, updatedAt: input.updatedAt })
		.where(
			and(
				scope,
				sql`cast(${tediObjectives.gateConfig} as text) is not distinct from ${input.snapshot}`,
			),
		)
		.returning({ id: tediObjectives.id });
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
		metadata: jsonParameter({
			rationaleRecordId: input.graduation.rationaleRecordId,
			previousLevel: input.graduation.previousLevel,
			newLevel: input.gateConfig.autonomyLevel,
		}).as("metadata"),
		timestamp: epochTimestamp(input.updatedAt).as("timestamp"),
	};

	const promoted = db
		.$with("promoted", { id: tediObjectives.id })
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
		(await db.with(promoted, audited).select({ id: audited.id }).from(audited))
			.length === 1
	);
}

/** True for a missing or `{}` gate config (both mean "ungated"). */
export function isEmptyGateConfig(
	gateConfig: Record<string, JsonValue> | undefined,
): boolean {
	return !gateConfig || Object.keys(gateConfig).length === 0;
}
