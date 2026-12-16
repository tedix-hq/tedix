import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { coreTable } from "../core-store/client";
import { anyIds } from "../core-store/dialect";
import type { DbQueryClient } from "../query-client";
import {
	type CapabilityLink,
	type CapabilityLinkKind,
	type CapabilityPaceLayer,
	capabilityLinks as d1CapabilityLinks,
	MAX_CAPABILITY_DEPTH,
	orgCapabilities as d1OrgCapabilities,
} from "../schema/capabilities";
import { skillEntries as d1SkillEntries } from "../schema/cognitive";
import { tediObjectives as d1TediObjectives } from "../schema/tedi-objectives";
import {
	assertWithinReadLimit,
	MAX_CAPABILITY_LINK_READ_ROWS,
	MAX_CAPABILITY_READ_ROWS,
} from "./capability-errors";

export interface CapabilityCoverageEntry {
	capabilityId: string;
	name: string;
	slug: string;
	parentId: string | null;
	depth: number;
	paceLayer: CapabilityPaceLayer;
	valueStream: string | null;
	maturityScore: number | null;
	linkedSkillCount: number;
	/** lifecycleState → count for linked skills (maturity mix) */
	skillLifecycleMix: Record<string, number>;
	/** paceLayer → count for linked skills */
	skillPaceLayerMix: Record<string, number>;
	linkedTediCount: number;
	linkedObjectiveCount: number;
	linkedAppCount: number;
}

export interface CapabilityCoverageReport {
	capabilities: CapabilityCoverageEntry[];
	totals: {
		capabilityCount: number;
		mappedSkillCount: number;
		mappedTediCount: number;
		mappedObjectiveCount: number;
		mappedAppCount: number;
	};
}

export interface UnmappedSkillEntry {
	id: string;
	title: string;
	slug: string | null;
	lifecycleState: string | null;
	paceLayer: string | null;
	appId: string | null;
}

export interface UnmappedObjectiveEntry {
	id: string;
	tediId: string | null;
	title: string;
	type: string;
	status: string;
}

export interface UnmappedEntityReport {
	skills: UnmappedSkillEntry[];
	objectives: UnmappedObjectiveEntry[];
	totals: {
		unmappedSkillCount: number;
		unmappedObjectiveCount: number;
		skillTotal: number;
		objectiveTotal: number;
	};
}

// ============================================================================
// Coverage report
// ============================================================================

/**
 * Per-capability coverage: linked skill count + skill maturity mix
 * (lifecycle + pace-layer distributions of linked skills), linked tedis,
 * objectives, and apps. Active capabilities only.
 */
export async function getCapabilityCoverage(
	db: DbQueryClient,
	organizationId: string,
	options?: { maxCapabilityRows?: number; maxLinkRows?: number },
): Promise<CapabilityCoverageReport> {
	const orgCapabilities = coreTable(db, d1OrgCapabilities);
	const capabilityLinks = coreTable(db, d1CapabilityLinks);
	const skillEntries = coreTable(db, d1SkillEntries);
	const maxCapabilityRows =
		options?.maxCapabilityRows ?? MAX_CAPABILITY_READ_ROWS;
	const maxLinkRows = options?.maxLinkRows ?? MAX_CAPABILITY_LINK_READ_ROWS;

	const capabilities = await db
		.select()
		.from(orgCapabilities)
		.where(
			and(
				eq(orgCapabilities.organizationId, organizationId),
				eq(orgCapabilities.status, "active"),
			),
		)
		.orderBy(asc(orgCapabilities.name))
		.limit(maxCapabilityRows + 1);
	assertWithinReadLimit(capabilities, maxCapabilityRows, "capabilities");

	const links = await db
		.select()
		.from(capabilityLinks)
		.where(eq(capabilityLinks.organizationId, organizationId))
		.limit(maxLinkRows + 1);
	assertWithinReadLimit(links, maxLinkRows, "capability links");

	// Depth per capability from the in-memory parent chain.
	const byId = new Map(capabilities.map((cap) => [cap.id, cap]));
	const depthOf = (capId: string): number => {
		let depth = 1;
		let current = byId.get(capId);
		while (current?.parentId && depth <= MAX_CAPABILITY_DEPTH) {
			current = byId.get(current.parentId);
			if (current) depth += 1;
			else break;
		}
		return depth;
	};

	// Lifecycle/pace mix for every linked skill in one set-membership read.
	const skillIds = [
		...new Set(
			links
				.filter((link) => link.entityKind === "skill")
				.map((link) => link.entityId),
		),
	];
	const skillMeta = new Map<
		string,
		{ lifecycleState: string | null; paceLayer: string | null }
	>();
	if (skillIds.length > 0) {
		const rows = await db
			.select({
				id: skillEntries.id,
				lifecycleState: skillEntries.lifecycleState,
				paceLayer: skillEntries.paceLayer,
			})
			.from(skillEntries)
			.where(anyIds(db, skillEntries.id, skillIds));
		for (const row of rows) {
			skillMeta.set(row.id, {
				lifecycleState: row.lifecycleState,
				paceLayer: row.paceLayer,
			});
		}
	}

	const linksByCapability = new Map<string, CapabilityLink[]>();
	for (const link of links) {
		const bucket = linksByCapability.get(link.capabilityId) ?? [];
		bucket.push(link);
		linksByCapability.set(link.capabilityId, bucket);
	}

	const entries: CapabilityCoverageEntry[] = capabilities.map((cap) => {
		const capLinks = linksByCapability.get(cap.id) ?? [];
		const skillLinks = capLinks.filter((link) => link.entityKind === "skill");
		const skillLifecycleMix: Record<string, number> = {};
		const skillPaceLayerMix: Record<string, number> = {};
		for (const link of skillLinks) {
			const meta = skillMeta.get(link.entityId);
			const lifecycle = meta?.lifecycleState ?? "unknown";
			const pace = meta?.paceLayer ?? "unknown";
			skillLifecycleMix[lifecycle] = (skillLifecycleMix[lifecycle] ?? 0) + 1;
			skillPaceLayerMix[pace] = (skillPaceLayerMix[pace] ?? 0) + 1;
		}
		return {
			capabilityId: cap.id,
			name: cap.name,
			slug: cap.slug,
			parentId: cap.parentId,
			depth: depthOf(cap.id),
			paceLayer: cap.paceLayer,
			valueStream: cap.valueStream,
			maturityScore: cap.maturityScore,
			linkedSkillCount: skillLinks.length,
			skillLifecycleMix,
			skillPaceLayerMix,
			linkedTediCount: capLinks.filter((link) => link.entityKind === "tedi")
				.length,
			linkedObjectiveCount: capLinks.filter(
				(link) => link.entityKind === "objective",
			).length,
			linkedAppCount: capLinks.filter((link) => link.entityKind === "app")
				.length,
		};
	});

	const activeCapabilityIds = new Set(capabilities.map((cap) => cap.id));
	const distinctMapped = (kind: CapabilityLinkKind): number =>
		new Set(
			links
				.filter(
					(link) =>
						link.entityKind === kind &&
						activeCapabilityIds.has(link.capabilityId),
				)
				.map((link) => link.entityId),
		).size;

	return {
		capabilities: entries,
		totals: {
			capabilityCount: capabilities.length,
			mappedSkillCount: distinctMapped("skill"),
			mappedTediCount: distinctMapped("tedi"),
			mappedObjectiveCount: distinctMapped("objective"),
			mappedAppCount: distinctMapped("app"),
		},
	};
}

// ============================================================================
// Unmapped-entity report (the relevance-filter gap list)
// ============================================================================

/**
 * Skills and objectives with NO capability link — the Wilmes relevance-filter
 * gap: entities the pattern-mining loops cannot situate against what the
 * business does.
 *
 * Skills: org rows excluding archived lifecycle; app-scoped rows (appId set)
 * are excluded by default because they are MCP progressive-disclosure docs,
 * not org routines (see the WS6 portfolio population audit note).
 * Objectives: active only.
 */
export async function getUnmappedEntities(
	db: DbQueryClient,
	organizationId: string,
	options?: { includeAppScopedSkills?: boolean; limit?: number },
): Promise<UnmappedEntityReport> {
	const skillEntries = coreTable(db, d1SkillEntries);
	const capabilityLinks = coreTable(db, d1CapabilityLinks);
	const tediObjectives = coreTable(db, d1TediObjectives);
	const limit = options?.limit ?? 100;

	const skillConditions = [
		eq(skillEntries.organizationId, organizationId),
		isNull(capabilityLinks.id),
	];
	// NULL lifecycle counts as draft, not archived: `lifecycle_state <>
	// 'archived'` alone is NULL (not true) for NULL rows and silently drops
	// them from the gap list.
	const notArchived = sql`coalesce(${skillEntries.lifecycleState}, 'draft') <> 'archived'`;
	skillConditions.push(notArchived);
	if (!options?.includeAppScopedSkills) {
		skillConditions.push(isNull(skillEntries.appId));
	}

	const unmappedSkills = await db
		.select({
			id: skillEntries.id,
			title: skillEntries.title,
			slug: skillEntries.slug,
			lifecycleState: skillEntries.lifecycleState,
			paceLayer: skillEntries.paceLayer,
			appId: skillEntries.appId,
		})
		.from(skillEntries)
		.leftJoin(
			capabilityLinks,
			and(
				eq(capabilityLinks.entityId, skillEntries.id),
				eq(capabilityLinks.entityKind, "skill"),
				eq(capabilityLinks.organizationId, organizationId),
			),
		)
		.where(and(...skillConditions))
		.orderBy(asc(skillEntries.title))
		.limit(limit);

	const skillTotalConditions = [
		eq(skillEntries.organizationId, organizationId),
		notArchived,
	];
	if (!options?.includeAppScopedSkills) {
		skillTotalConditions.push(isNull(skillEntries.appId));
	}
	const skillTotal = await db.$count(
		skillEntries,
		and(...skillTotalConditions),
	);

	const unmappedObjectives = await db
		.select({
			id: tediObjectives.id,
			tediId: tediObjectives.tediId,
			title: tediObjectives.title,
			type: tediObjectives.type,
			status: tediObjectives.status,
		})
		.from(tediObjectives)
		.leftJoin(
			capabilityLinks,
			and(
				eq(capabilityLinks.entityId, tediObjectives.id),
				eq(capabilityLinks.entityKind, "objective"),
				eq(capabilityLinks.organizationId, organizationId),
			),
		)
		.where(
			and(
				eq(tediObjectives.orgId, organizationId),
				eq(tediObjectives.status, "active"),
				isNull(capabilityLinks.id),
			),
		)
		.orderBy(asc(tediObjectives.title))
		.limit(limit);

	const objectiveTotal = await db.$count(
		tediObjectives,
		and(
			eq(tediObjectives.orgId, organizationId),
			eq(tediObjectives.status, "active"),
		),
	);

	return {
		skills: unmappedSkills.map((row) => ({
			id: row.id,
			title: row.title,
			slug: row.slug,
			lifecycleState: row.lifecycleState,
			paceLayer: row.paceLayer,
			appId: row.appId,
		})),
		objectives: unmappedObjectives,
		totals: {
			unmappedSkillCount: unmappedSkills.length,
			unmappedObjectiveCount: unmappedObjectives.length,
			skillTotal,
			objectiveTotal,
		},
	};
}
