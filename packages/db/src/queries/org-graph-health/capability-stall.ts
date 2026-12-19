import { and, eq, inArray, notInArray, sql } from "drizzle-orm";
import { alias as pgAlias } from "drizzle-orm/pg-core";
import { alias as sqliteAlias } from "drizzle-orm/sqlite-core";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import { coreStore } from "../../core-store/dialect";
import {
	type CapabilityPaceLayer,
	capabilityLinks as schemaCapabilityLinks,
	orgCapabilities as schemaOrgCapabilities,
} from "../../schema/capabilities";
import { tediObjectives as schemaTediObjectives } from "../../schema/tedi-objectives";
import {
	workItemRelations as schemaWorkItemRelations,
	workItems as schemaWorkItems,
} from "../../schema/work-items";
import { chunkForBoundParams } from "../../utils/batch";
import { ORG_GRAPH_IN_LIST_CHUNK, TERMINAL_DISPOSITIONS } from "./shared";

const CAPABILITY_LINK_SCAN_CAP = 1000;

export interface OrgGraphCapabilityStall {
	valueStream: string | null;
	paceLayer: CapabilityPaceLayer;
	capabilityId: string;
	/** Accepted work items blocked by a non-terminal dependency. */
	dependencyBlockedCount: number;
}

/** Roll up dependency-blocked work from linked objectives to their capabilities. */
export async function computeCapabilityStall(
	db: DbClient,
	orgId: string,
	projectId?: string,
): Promise<{
	rows: OrgGraphCapabilityStall[];
	available: boolean;
	note?: string;
}> {
	const capabilityLinks = coreTable(db, schemaCapabilityLinks);
	const orgCapabilities = coreTable(db, schemaOrgCapabilities);
	const tediObjectives = coreTable(db, schemaTediObjectives);
	const workItemRelations = coreTable(db, schemaWorkItemRelations);
	const workItems = coreTable(db, schemaWorkItems);
	const alias =
		coreStore(db) === "postgres"
			? (pgAlias as unknown as typeof sqliteAlias)
			: sqliteAlias;
	const linkRows = await db
		.select({
			capabilityId: capabilityLinks.capabilityId,
			objectiveId: capabilityLinks.entityId,
		})
		.from(capabilityLinks)
		.where(
			and(
				eq(capabilityLinks.organizationId, orgId),
				eq(capabilityLinks.entityKind, "objective"),
			),
		)
		.limit(CAPABILITY_LINK_SCAN_CAP);

	if (linkRows.length === 0) {
		return {
			rows: [],
			available: false,
			note: "capabilityStall: no capability→objective links in this org.",
		};
	}

	// An objective may map to several capabilities.
	const capsByObjective = new Map<string, Set<string>>();
	for (const link of linkRows) {
		const set = capsByObjective.get(link.objectiveId) ?? new Set<string>();
		set.add(link.capabilityId);
		capsByObjective.set(link.objectiveId, set);
	}
	const objectiveIds = [...capsByObjective.keys()];

	// Verify org ownership because capability_links.entityId is polymorphic.
	const validObjectiveIds = new Set<string>();
	for (const idChunk of chunkForBoundParams(
		objectiveIds,
		ORG_GRAPH_IN_LIST_CHUNK,
	)) {
		const rows = await db
			.select({ id: tediObjectives.id })
			.from(tediObjectives)
			.where(
				and(
					eq(tediObjectives.orgId, orgId),
					inArray(tediObjectives.id, idChunk),
				),
			);
		for (const row of rows) validObjectiveIds.add(row.id);
	}

	const objectiveStall = new Map<string, number>();
	let anyWork = false;
	const validIds = objectiveIds.filter((id) => validObjectiveIds.has(id));
	for (const idChunk of chunkForBoundParams(
		validIds,
		ORG_GRAPH_IN_LIST_CHUNK,
	)) {
		const dependent = alias(workItems, "dependent");
		const blocker = alias(workItems, "blocker");
		const rows = await db
			.select({
				objectiveId: sql<string>`${dependent.objectiveId}`.as("objectiveId"),
				blockedCount: sql<number>`count(DISTINCT ${dependent.id})`.as(
					"blockedCount",
				),
			})
			.from(workItemRelations)
			.innerJoin(
				dependent,
				and(
					eq(dependent.id, workItemRelations.toWorkItemId),
					eq(dependent.orgId, orgId),
				),
			)
			.innerJoin(
				blocker,
				and(
					eq(blocker.id, workItemRelations.fromWorkItemId),
					eq(blocker.orgId, orgId),
				),
			)
			.where(
				and(
					eq(workItemRelations.orgId, orgId),
					eq(workItemRelations.relationType, "blocks"),
					inArray(dependent.objectiveId, idChunk),
					eq(dependent.disposition, "accepted"),
					notInArray(blocker.disposition, TERMINAL_DISPOSITIONS),
					projectId ? eq(dependent.projectId, projectId) : undefined,
				),
			)
			.groupBy(dependent.objectiveId);
		for (const row of rows) {
			if (!row.objectiveId) continue;
			anyWork = true;
			objectiveStall.set(row.objectiveId, Number(row.blockedCount ?? 0));
		}
	}

	if (!anyWork) {
		return {
			rows: [],
			available: false,
			note: "capabilityStall: capability→objective links exist but none of the linked objectives has dependency-blocked work.",
		};
	}

	// Roll the per-objective stall up to each capability it realizes.
	const capStall = new Map<string, number>();
	for (const [objectiveId, blockedCount] of objectiveStall) {
		const caps = capsByObjective.get(objectiveId);
		if (!caps) continue;
		for (const capabilityId of caps) {
			capStall.set(
				capabilityId,
				(capStall.get(capabilityId) ?? 0) + blockedCount,
			);
		}
	}

	const capabilityIds = [...capStall.keys()];
	const capMeta = new Map<
		string,
		{ valueStream: string | null; paceLayer: CapabilityPaceLayer }
	>();
	for (const idChunk of chunkForBoundParams(
		capabilityIds,
		ORG_GRAPH_IN_LIST_CHUNK,
	)) {
		const rows = await db
			.select({
				id: orgCapabilities.id,
				valueStream: orgCapabilities.valueStream,
				paceLayer: orgCapabilities.paceLayer,
			})
			.from(orgCapabilities)
			.where(
				and(
					eq(orgCapabilities.organizationId, orgId),
					inArray(orgCapabilities.id, idChunk),
				),
			);
		for (const row of rows) {
			capMeta.set(row.id, {
				valueStream: row.valueStream,
				paceLayer: row.paceLayer,
			});
		}
	}

	const rows: OrgGraphCapabilityStall[] = capabilityIds
		.map((capabilityId) => {
			const blockedCount = capStall.get(capabilityId) ?? 0;
			const meta = capMeta.get(capabilityId);
			return {
				valueStream: meta?.valueStream ?? null,
				paceLayer: meta?.paceLayer ?? "record",
				capabilityId,
				dependencyBlockedCount: blockedCount,
			} satisfies OrgGraphCapabilityStall;
		})
		.filter((row) => row.dependencyBlockedCount > 0)
		.sort((a, b) => {
			const aTotal = a.dependencyBlockedCount;
			const bTotal = b.dependencyBlockedCount;
			if (aTotal !== bTotal) return bTotal - aTotal;
			return a.capabilityId < b.capabilityId
				? -1
				: a.capabilityId > b.capabilityId
					? 1
					: 0;
		});

	return { rows, available: true };
}
