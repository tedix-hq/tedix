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
			.selectDistinct({ objectName: billingHistoricalExposures.objectName })
			.from(billingHistoricalExposures)
			.limit(ROW_LIMIT),
	]);
	if ([rows, audited, exposed].some((read) => read.length === ROW_LIMIT))
		throw new Error("Tedi object names exceed the census limit");
	const live = rows.filter((row) => row.retiredAt === null);
	const current = (row: (typeof rows)[number]) =>
		row.isolateAgentId ?? row.slug;
	return {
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
