import { inArray, sql } from "drizzle-orm";
import type { DbQueryClient } from "../query-client";
import {
	auditEvents,
	billingHistoricalExposures,
	tedis,
} from "../schema-pg/core";

const ROW_LIMIT = 5_000;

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
				retiredAt: tedis.retiredAt,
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
		liveNotActive: live.filter((row) => row.status !== "active").length,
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
