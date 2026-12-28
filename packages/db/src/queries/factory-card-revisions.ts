import { and, desc, eq, notExists, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { DbQueryClient } from "../query-client";
import { learningInteractionEvents as events } from "../schema-pg/tables/evaluations";

export async function listPendingFactoryCardRevisions(
	db: DbQueryClient,
	orgId: string,
	outputId: string,
	personId: string,
) {
	const paired = alias(events, "paired");
	return db
		.select()
		.from(events)
		.where(
			and(
				eq(events.organizationId, orgId),
				eq(events.scopeKind, "personal"),
				eq(events.scopeId, personId),
				eq(events.targetId, outputId),
				eq(
					sql`${events.metadata} ->> 'schema'`,
					"tedix.factory-card-change.v1",
				),
				notExists(
					db
						.select({ one: sql`1` })
						.from(paired)
						.where(
							and(
								eq(paired.organizationId, orgId),
								eq(
									paired.clientEventId,
									sql`'factory-card-rewrite:' || ${events.id}`,
								),
							),
						),
				),
			),
		)
		.orderBy(desc(events.occurredAt))
		.limit(50);
}
