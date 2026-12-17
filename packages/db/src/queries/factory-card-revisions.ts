import { and, desc, eq, notExists, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { coreTable } from "../core-store/client";
import { jsonRead } from "../core-store/dialect";
import type { DbQueryClient } from "../query-client";
import { learningInteractionEvents } from "../schema/learning-feedback";

export async function listPendingFactoryCardRevisions(
	db: DbQueryClient,
	orgId: string,
	outputId: string,
	personId: string,
) {
	const events = coreTable(db, learningInteractionEvents);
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
					jsonRead(db, events.metadata, ["schema"]),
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
