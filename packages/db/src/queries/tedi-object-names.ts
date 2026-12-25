import { inArray, or, sql } from "drizzle-orm";
import type { AnyPgColumn, PgTable } from "drizzle-orm/pg-core";
import { pgTextArray } from "../core-store/pg-sql";
import type { DbQueryClient } from "../query-client";
import {
	auditEvents,
	billingHistoricalExposures,
	chatDispatchIdempotency,
	kernelRuntimeRuns,
	skillRuns,
	tediCallCosts,
	tediCronExecutions,
	tediRuntimeEvents,
	tediSessionStates,
	tedis,
	tediUsageEvents,
} from "../schema-pg/core";
import { D1_RETENTION_TABLES } from "./d1-retention-tables";

const ROW_LIMIT = 5_000;
/** Runtime events younger than this are still in the core store. */
const NEVER_USED_MAX_AGE_MS =
	D1_RETENTION_TABLES.tedi_runtime_events!.minKeepDays * 86_400_000;

/**
 * Which of these tedis the core store proves were never used, so that having
 * no stored object is expected and not a lost or misplaced one. A tedi
 * qualifies only while all of this holds: its object name is still the id it
 * was created with (a rebind changes it), it is younger than the shortest
 * event retention, no activity clock on its row is set, and no run, event,
 * call, session or message names it. Anything unknown counts as used.
 */
async function readNeverUsedTedis(
	db: DbQueryClient,
	rows: Pick<
		typeof tedis.$inferSelect,
		| "id"
		| "isolateAgentId"
		| "createdAt"
		| "lastActivityAt"
		| "lastHeartbeatAt"
		| "lastSeenAt"
		| "lastSyncAt"
		| "idleSince"
		| "lastBackupHandles"
		| "bodyGenerationId"
	>[],
	now: number,
): Promise<Set<string>> {
	const candidates = rows
		.filter((row) => {
			// Written by CURRENT_TIMESTAMP: UTC without a zone.
			const createdAt = Date.parse(
				`${row.createdAt?.replace(" ", "T").replace(/Z$/, "")}Z`,
			);
			return (
				row.isolateAgentId === row.id &&
				now - createdAt < NEVER_USED_MAX_AGE_MS &&
				!row.lastActivityAt &&
				!row.lastHeartbeatAt &&
				!row.lastSeenAt &&
				!row.lastSyncAt &&
				!row.idleSince &&
				!row.lastBackupHandles &&
				!row.bodyGenerationId
			);
		})
		.map((row) => row.id);
	if (!candidates.length) return new Set();
	// The first index entry at or after the id. A plain EXISTS on an id that no
	// row has makes Postgres read each whole table.
	const names = (table: PgTable, column: AnyPgColumn) =>
		sql`(SELECT ${column} FROM ${table} WHERE ${column} >= ${tedis.id} ORDER BY ${column} LIMIT 1) = ${tedis.id}`;
	const used = await db
		.select({ id: tedis.id })
		.from(tedis)
		.where(
			sql`${tedis.id} = ANY(${pgTextArray(candidates)}::text[]) AND ${or(
				...[
					tediRuntimeEvents,
					tediCallCosts,
					tediUsageEvents,
					tediSessionStates,
					tediCronExecutions,
					chatDispatchIdempotency,
					skillRuns,
				].map((table) => names(table, table.tediId)),
				names(kernelRuntimeRuns, kernelRuntimeRuns.delegatedTediId),
			)}`,
		);
	const usedIds = new Set(used.map((row) => row.id));
	return new Set(candidates.filter((id) => !usedIds.has(id)));
}

/**
 * Every runtime object name the core store records, across organizations, for
 * the platform census of stored tedi objects. `live` and `retired` hold each
 * tedi's current name; `former` holds names used before a rebind, a rename or
 * a purge, from the tedi row, the audit log and billing exposure records.
 * Audit rows past their retention are gone, so `former` can miss old names.
 */
export async function readTediObjectNames(db: DbQueryClient) {
	const [rows, audited, exposed] = await Promise.all([
		db
			.select({
				id: tedis.id,
				organizationId: tedis.organizationId,
				slug: tedis.slug,
				retiredSlug: tedis.retiredSlug,
				isolateAgentId: tedis.isolateAgentId,
				bodyGenerationExternalId: tedis.bodyGenerationExternalId,
				status: tedis.status,
				runtimeProfileId: tedis.runtimeProfileId,
				retiredAt: tedis.retiredAt,
				createdAt: tedis.createdAt,
				lastActivityAt: tedis.lastActivityAt,
				lastHeartbeatAt: tedis.lastHeartbeatAt,
				lastSeenAt: tedis.lastSeenAt,
				lastSyncAt: tedis.lastSyncAt,
				idleSince: tedis.idleSince,
				lastBackupHandles: tedis.lastBackupHandles,
				bodyGenerationId: tedis.bodyGenerationId,
			})
			.from(tedis)
			.limit(ROW_LIMIT),
		db
			.select({
				tediId: auditEvents.resourceId,
				slug: sql<string | null>`${auditEvents.metadata}->>'slug'`,
				retiredSlug: sql<
					string | null
				>`${auditEvents.metadata}->>'retiredSlug'`,
				previous: sql<string | null>`${auditEvents.metadata}->>'previous'`,
				isolateAgentId: sql<
					string | null
				>`${auditEvents.metadata}->>'isolateAgentId'`,
			})
			.from(auditEvents)
			.where(
				inArray(auditEvents.action, [
					"tedi.provision",
					"tedi.rebind",
					"tedi.retire",
					"tedi.decommission",
					"tedi.purge",
				]),
			)
			.limit(ROW_LIMIT),
		db
			.selectDistinct({
				tediId: billingHistoricalExposures.tediId,
				objectName: billingHistoricalExposures.objectName,
			})
			.from(billingHistoricalExposures)
			.limit(ROW_LIMIT),
	]);
	if ([rows, audited, exposed].some((read) => read.length === ROW_LIMIT))
		throw new Error("Tedi object names exceed the census limit");
	const live = rows.filter((row) => row.retiredAt === null);
	const neverUsed = await readNeverUsedTedis(db, live, Date.now());
	const current = (row: (typeof rows)[number]) =>
		row.isolateAgentId ?? row.slug;
	const currentOwners = new Map<string, number>();
	for (const row of rows)
		currentOwners.set(current(row), (currentOwners.get(current(row)) ?? 0) + 1);
	const formerOwners = new Map<string, Set<string>>();
	const usedBy = (tediId: string | null, names: (string | null)[]) => {
		for (const name of names) {
			if (!name) continue;
			const owners = formerOwners.get(name) ?? new Set<string>();
			formerOwners.set(name, owners.add(tediId ?? "unknown"));
		}
	};
	for (const row of rows)
		usedBy(row.id, [
			row.slug,
			row.retiredSlug,
			row.bodyGenerationExternalId,
			current(row),
		]);
	for (const { tediId, ...names } of audited)
		usedBy(tediId, Object.values(names));
	for (const row of exposed) usedBy(row.tediId, [row.objectName]);
	return {
		/** Live tedis whose current name is also another tedi's current name. */
		liveSharingName: live.filter((row) => currentOwners.get(current(row))! > 1)
			.length,
		/** Live tedis whose current name another tedi has, or once had, as its name or slug. */
		liveOnUsedName: live.filter((row) =>
			[...(formerOwners.get(current(row)) ?? [])].some((id) => id !== row.id),
		).length,
		/** Each live tedi's identity by its current name. */
		owners: Object.fromEntries(
			live.map((row) => [
				current(row),
				{ tediId: row.id, orgId: row.organizationId },
			]),
		),
		/** Any live tedi's hostname; the census itself is not scoped to it. */
		edgeSlug: live[0]?.slug ?? null,
		live: live.map(current),
		/** The live names whose tedi was never used, so may have no store yet. */
		neverUsed: live.filter((row) => neverUsed.has(row.id)).map(current),
		liveNotActive: live.filter((row) => row.status !== "active").length,
		missingRuntimeProfiles: rows.filter((row) => row.runtimeProfileId === null)
			.length,
		retired: rows.filter((row) => row.retiredAt !== null).map(current),
		former: [
			...new Set(
				[
					...rows.flatMap((row) => [
						row.id,
						row.slug,
						row.retiredSlug,
						row.bodyGenerationExternalId,
					]),
					...audited.flatMap((row) => Object.values(row)),
					...exposed.map((row) => row.objectName),
				].filter((name): name is string => Boolean(name)),
			),
		],
	};
}
