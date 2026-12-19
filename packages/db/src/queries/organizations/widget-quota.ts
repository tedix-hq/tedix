import { sql } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { jsonRead } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import {
	type OrganizationMetadata,
	organizations as d1Organizations,
} from "../../schema/organizations";

/**
 * Project the embedded widget turn quota an organization set, or null per
 * ceiling when it never did. Pure; a malformed value counts as unset.
 */
export function projectOrganizationWidgetQuota(
	metadata: OrganizationMetadata | null | undefined,
) {
	const quota = metadata?.tediWidget?.turnQuota;
	const read = (value: unknown): number | null =>
		typeof value === "number" && Number.isInteger(value) && value > 0
			? value
			: null;
	return {
		visitorTurnsPerHour: read(quota?.visitorTurnsPerHour),
		originTurnsPerHour: read(quota?.originTurnsPerHour),
	};
}

export interface OrganizationWidgetQuotaStatus {
	id: string;
	slug: string;
	name: string;
	visitorTurnsPerHour: number | null;
	originTurnsPerHour: number | null;
}

/**
 * Platform-operator drift read: every active (non-retired) organization with
 * only its embedded widget turn quota. No other metadata leaves this query.
 */
export async function listOrganizationWidgetQuotaStatus(
	db: DbQueryClient,
): Promise<OrganizationWidgetQuotaStatus[]> {
	const organizations = coreTable(db, d1Organizations);
	const rows = await db
		.select({
			id: organizations.id,
			slug: organizations.slug,
			name: organizations.name,
			metadata: organizations.metadata,
		})
		.from(organizations)
		.where(sql`${jsonRead(db, organizations.metadata, ["retiredAt"])} IS NULL`)
		.orderBy(organizations.slug);
	return rows.map((row) => ({
		id: row.id,
		slug: row.slug,
		name: row.name,
		...projectOrganizationWidgetQuota(row.metadata),
	}));
}
