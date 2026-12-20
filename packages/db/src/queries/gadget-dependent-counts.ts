import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { coreTable } from "../core-store/client";
import type { DbQueryClient } from "../query-client";
import { osCollaborationProposals as d1OsCollaborationProposals } from "../schema/os-collaboration-proposals";
import { osGadgetExecutions as d1OsGadgetExecutions } from "../schema/os-gadget-executions";
import {
	osShareLinks as d1OsShareLinks,
	osShareSkillReadGrants as d1OsShareSkillReadGrants,
} from "../schema/os-shares";
import { LIVE_EXECUTION_STATES } from "../utils/row-dependent-helpers";

export async function loadGadgetDependentCounts(
	db: DbQueryClient,
	orgId: string,
	gadgetId: string,
	readGrantCount?: number,
) {
	const osCollaborationProposals = coreTable(db, d1OsCollaborationProposals);
	const osShareLinks = coreTable(db, d1OsShareLinks);
	const osShareSkillReadGrants = coreTable(db, d1OsShareSkillReadGrants);
	const osGadgetExecutions = coreTable(db, d1OsGadgetExecutions);
	const [openProposals, shares, liveExecutions] = await db.batch([
		db
			.select({ count: sql<number>`count(*)`.mapWith(Number) })
			.from(osCollaborationProposals)
			.where(
				and(
					eq(osCollaborationProposals.organizationId, orgId),
					eq(osCollaborationProposals.documentType, "gadget"),
					eq(osCollaborationProposals.documentId, gadgetId),
					eq(osCollaborationProposals.status, "open"),
				),
			),
		db
			.select({ count: sql<number>`count(*)`.mapWith(Number) })
			.from(osShareLinks)
			.where(
				and(
					eq(osShareLinks.organizationId, orgId),
					eq(osShareLinks.resourceType, "gadget"),
					eq(osShareLinks.resourceId, gadgetId),
					isNull(osShareLinks.revokedAt),
				),
			),
		db
			.select({ count: sql<number>`count(*)`.mapWith(Number) })
			.from(osGadgetExecutions)
			.where(
				and(
					eq(osGadgetExecutions.organizationId, orgId),
					eq(osGadgetExecutions.gadgetId, gadgetId),
					inArray(osGadgetExecutions.status, [...LIVE_EXECUTION_STATES]),
				),
			),
	]);
	const grants =
		readGrantCount ??
		(
			await db
				.select({ count: sql<number>`count(*)`.mapWith(Number) })
				.from(osShareSkillReadGrants)
				.where(
					and(
						eq(osShareSkillReadGrants.organizationId, orgId),
						eq(osShareSkillReadGrants.gadgetId, gadgetId),
						isNull(osShareSkillReadGrants.revokedAt),
					),
				)
		)[0]?.count ??
		0;

	return {
		proposalCount: openProposals[0]?.count ?? 0,
		shareCount: shares[0]?.count ?? 0,
		grants,
		executions: liveExecutions[0]?.count ?? 0,
	};
}
