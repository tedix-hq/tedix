import { retryLogRead } from "../utils/retry-log-read";
import { auditFilterCandidates } from "./audit/filter-plan";
import { and, desc, eq, gte, inArray, isNull } from "drizzle-orm";
import type { DbClient } from "../client";
import { memoryFacts } from "../schema-pg/tables/memory";

import { readAuditStores } from "./audit-delivery/read";
import {
	auditReadIndexedColumns,
	auditReadTable,
} from "./audit-delivery/tables";

import type { DbQueryClient } from "../query-client";
import { compareTimestampId, mergeLogStoreRows } from "../utils/log-store";

export async function hasActiveMemoryFactSource(
	db: DbClient,
	input: { organizationId: string; source: string },
): Promise<boolean> {
	const table = memoryFacts;
	const [row] = await db
		.select({ id: table.id })
		.from(table)
		.where(
			and(
				eq(table.organizationId, input.organizationId),
				eq(table.source, input.source),
				isNull(table.archivedAt),
			),
		)
		.limit(1);
	return row !== undefined;
}

export async function listHomeOperatorDecisionAuditEvents(
	db: DbClient,
	input: {
		organizationId: string;
		since: Date;
		actions: string[];
		limit: number;
	},
) {
	const read = async (store: DbQueryClient) =>
		retryLogRead(store, async () => {
			const auditEvents = auditReadTable(store);
			const candidates = await auditFilterCandidates(store, {
				organizationId: input.organizationId,
				actions: input.actions,
				startDate: input.since.toISOString(),
			});
			const whereClause = and(
				eq(auditEvents.organizationId, input.organizationId),
				eq(auditEvents.actorType, "user"),
				// bound-params: sole caller passes the fixed DECISION_ACTIONS verb set.
				inArray(auditEvents.action, input.actions),
				gte(auditEvents.timestamp, input.since),
				candidates?.condition,
			);
			return store
				.select(auditReadIndexedColumns(store, !!candidates))
				.from(candidates?.table(whereClause, input.limit) ?? auditEvents)
				.where(whereClause)
				.orderBy(desc(auditEvents.timestamp), desc(auditEvents.id))
				.limit(input.limit);
		});
	const pages = await readAuditStores(db, read, {
		from: input.since.toISOString(),
	});
	return pages
		? mergeLogStoreRows(pages, {
				compare: compareTimestampId("desc"),
				limit: input.limit,
			})
		: read(db);
}
