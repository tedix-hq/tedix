import { inArray, sql } from "drizzle-orm";
import type { DbQueryClient } from "../query-client";
import { auditEvents } from "../schema-pg/tables/access";
import { billingHistoricalExposures } from "../schema-pg/tables/billing";
import { tedis } from "../schema-pg/tables/tedis";

const ROW_LIMIT = 5_000;
/**
 * Every runtime object name the core store records, across organizations, for
 * the platform counts over stored tedi objects. `live` and `retired` hold each
 * tedi's current name; `former` holds names used before a rebind, a rename or
 * a purge, from the tedi row, the audit log and billing exposure records.
 * Audit rows past their retention are gone, so `former` can miss old names.
 */
export async function readTediObjectNames(db: DbQueryClient) {
	const [rows, audited, exposed] = await Promise.all([
		db
			.select({
				id: tedis.id,
				slug: tedis.slug,
				retiredSlug: tedis.retiredSlug,
				isolateAgentId: tedis.isolateAgentId,
				bodyGenerationExternalId: tedis.bodyGenerationExternalId,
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
		throw new Error("Tedi object names exceed the read limit");
	const live = rows.filter((row) => row.retiredAt === null);
	const current = (row: (typeof rows)[number]) =>
		row.isolateAgentId ?? row.slug;
	return {
		/** Each live tedi's current name by its id. */
		nameById: new Map(live.map((row) => [row.id, current(row)])),
		/** Any live tedi's hostname; the counts are not scoped to it. */
		edgeSlug: live[0]?.slug ?? null,
		live: live.map(current),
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
