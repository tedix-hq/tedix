import { and, desc, eq, gte, lte } from "drizzle-orm";
import type { DbClient } from "../client";
import { getLogStores } from "../log-stores";
import { auditEvents } from "../schema-pg/tables/access";
import { tediRuntimeEvents, tedis } from "../schema-pg/tables/tedis";
import { type TenantScope, normalizeTenantScope } from "../tenant-scope";
import {
	archiveColumnFilter,
	compareCreatedAtId,
	mergeLogStoreRows,
	readArchivedLogRows,
	readLogStoresAndArchives,
} from "../utils/log-store";
import { searchAuditEvents } from "./audit/search";
import { auditDeliveryBindings } from "./audit-delivery-context";
import { listPartitionObservabilityRows } from "./tedi-runtime-event-partitions";
import type { TediRuntimeEventRow } from "./tedi-runtime-event-writes";
import type { DbQueryClient } from "../query-client";

export type TediObservabilityRuntimeRow = Pick<
	TediRuntimeEventRow,
	"id" | "kind" | "runId" | "traceId" | "payload" | "createdAt"
>;

export interface TediObservabilityAuditRow {
	id: string;
	action: string;
	resourceType: string;
	resourceId: string | null;
	timestamp: Date;
}

export async function listTediObservabilityRows(
	db: DbClient,
	input: {
		organizationId: string;
		tediId: string;
		from: string;
		to: string;
		limit: number;
	} & TenantScope,
): Promise<{
	runtimeEvents: TediObservabilityRuntimeRow[];
	auditEvents: TediObservabilityAuditRow[];
	runtimeTruncated: boolean;
	auditTruncated: boolean;
}> {
	input = { ...input, ...normalizeTenantScope(input) };
	const rowLimit = input.limit + 1;
	const main = getLogStores(db)?.main;
	const readRuntimeRows = (store: DbQueryClient) => {
		return store
			.select({
				id: tediRuntimeEvents.id,
				kind: tediRuntimeEvents.kind,
				runId: tediRuntimeEvents.runId,
				traceId: tediRuntimeEvents.traceId,
				payload: tediRuntimeEvents.payload,
				createdAt: tediRuntimeEvents.createdAt,
			})
			.from(tediRuntimeEvents)
			.where(
				and(
					eq(tediRuntimeEvents.organizationId, input.organizationId),
					eq(tediRuntimeEvents.tediId, input.tediId),
					gte(tediRuntimeEvents.createdAt, input.from),
					lte(tediRuntimeEvents.createdAt, input.to),
				),
			)
			.orderBy(desc(tediRuntimeEvents.createdAt), desc(tediRuntimeEvents.id))
			.limit(rowLimit);
	};
	const readAuditRows = async (): Promise<TediObservabilityAuditRow[]> => {
		if (getLogStores(db) || auditDeliveryBindings(db)) {
			// Only main holds `tedis`; establish ownership before reading audit partitions.
			const [owner] = await db
				.select({ id: tedis.id })
				.from(tedis)
				.where(
					and(
						eq(tedis.id, input.tediId),
						eq(tedis.organizationId, input.organizationId),
					),
				)
				.limit(1);
			if (!owner) return [];

			const page = await searchAuditEvents(db, {
				withTotal: false,
				organizationId: input.organizationId,
				actorId: input.tediId,
				actorType: "tedi",
				startDate: input.from,
				endDate: input.to,
				limit: rowLimit,
			});
			return page.data;
		}

		return db
			.select({
				id: auditEvents.id,
				action: auditEvents.action,
				resourceType: auditEvents.resourceType,
				resourceId: auditEvents.resourceId,
				timestamp: auditEvents.timestamp,
			})
			.from(auditEvents)
			.innerJoin(
				tedis,
				and(
					eq(tedis.id, input.tediId),
					eq(tedis.organizationId, input.organizationId),
				),
			)
			.where(
				and(
					eq(auditEvents.organizationId, input.organizationId),
					eq(auditEvents.actorType, "tedi"),
					eq(auditEvents.actorId, input.tediId),
					gte(auditEvents.timestamp, new Date(input.from)),
					lte(auditEvents.timestamp, new Date(input.to)),
				),
			)
			.orderBy(desc(auditEvents.timestamp), desc(auditEvents.id))
			.limit(rowLimit);
	};
	const [runtimePages, auditRows] = await Promise.all([
		readLogStoresAndArchives<TediObservabilityRuntimeRow>(
			db,
			async (store) =>
				store === main
					? await readRuntimeRows(store)
					: await listPartitionObservabilityRows(store, {
							...input,
							limit: rowLimit,
						}),
			{
				from: input.from,
				to: input.to,
				readArchive: async (source) =>
					(
						await readArchivedLogRows<TediRuntimeEventRow>(source, {
							table: "tedi_runtime_events",
							ownerId: input.organizationId,
							from: input.from,
							to: input.to,
							limit: rowLimit,
							order: "desc",
							filters: archiveColumnFilter("tedi_id", input.tediId),
						})
					).map(({ id, kind, runId, traceId, payload, createdAt }) => ({
						id,
						kind,
						runId,
						traceId,
						payload,
						createdAt,
					})),
			},
		).then((pages) => pages ?? readRuntimeRows(db).then((rows) => [rows])),
		readAuditRows(),
	]);
	const runtimeRows = mergeLogStoreRows(runtimePages, {
		compare: compareCreatedAtId("desc"),
		limit: rowLimit,
	});
	return {
		runtimeEvents: runtimeRows.slice(0, input.limit),
		auditEvents: auditRows.slice(0, input.limit),
		runtimeTruncated: runtimeRows.length > input.limit,
		auditTruncated: auditRows.length > input.limit,
	};
}
