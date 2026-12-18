/**
 * Business Capability Map Query Helpers
 *
 * CRUD + tree + coverage + unmapped-entity reports for org_capabilities and
 * capability_links (flywheel remodel P5 #2 — the LeanIX/Porter capability
 * map). Used by the capabilities router and the Tedix OS heatmap.
 *
 * Invariants enforced here (not in the router):
 * - Tree depth ≤ MAX_CAPABILITY_DEPTH (3), including subtree height on moves.
 * - No cycles (a capability can never be parented under its own subtree).
 * - Parents must exist, be active, and belong to the same org.
 * - Link/unlink are idempotent (uniq_capability_links_target).
 * - Link targets must exist and belong to the capability's org
 *   (CapabilityLinkEntityError; `skipEntityValidation` for trusted bulk seeds).
 */

import { and, asc, eq, isNull } from "drizzle-orm";
import { coreTable } from "../core-store/client";
import { anyIds } from "../core-store/dialect";
import type { DbQueryClient } from "../query-client";
import {
	type CapabilityPaceLayer,
	type CapabilityStatus,
	MAX_CAPABILITY_DEPTH,
	type OrgCapability,
	orgCapabilities as d1OrgCapabilities,
} from "../schema/capabilities";
import {
	CapabilityDepthError,
	CapabilityParentError,
} from "./capability-errors";
import {
	assertValidParent,
	capabilityDepth,
	subtreeHeight,
	subtreeIds,
} from "./capability-tree";

// ============================================================================
// Types
// ============================================================================

export interface CreateCapabilityParams {
	id: string;
	organizationId: string;
	parentId?: string | null;
	name: string;
	slug: string;
	description?: string;
	valueStream?: string;
	paceLayer: CapabilityPaceLayer;
	maturityScore?: number | null;
	createdAt: string;
}

export interface UpdateCapabilityParams {
	name?: string;
	slug?: string;
	description?: string | null;
	valueStream?: string | null;
	paceLayer?: CapabilityPaceLayer;
	maturityScore?: number | null;
	/** string = re-parent, null = move to root, undefined = unchanged */
	parentId?: string | null;
	updatedAt: string;
}

export interface ListCapabilitiesOptions {
	organizationId: string;
	status?: CapabilityStatus;
	paceLayer?: CapabilityPaceLayer;
	parentId?: string | null;
	limit?: number;
	offset?: number;
}

// ============================================================================
// Capabilities — Read
// ============================================================================

export async function getCapabilityById(
	db: DbQueryClient,
	id: string,
): Promise<OrgCapability | undefined> {
	const orgCapabilities = coreTable(db, d1OrgCapabilities);
	const rows = await db
		.select()
		.from(orgCapabilities)
		.where(eq(orgCapabilities.id, id));
	return rows[0];
}

export async function getCapabilityByIdForOrganization(
	db: DbQueryClient,
	organizationId: string,
	id: string,
): Promise<OrgCapability | undefined> {
	const orgCapabilities = coreTable(db, d1OrgCapabilities);
	const rows = await db
		.select()
		.from(orgCapabilities)
		.where(
			and(
				eq(orgCapabilities.organizationId, organizationId),
				eq(orgCapabilities.id, id),
			),
		)
		.limit(1);
	return rows[0];
}

export async function listCapabilitiesByIdsForOrganization(
	db: DbQueryClient,
	organizationId: string,
	ids: readonly string[],
): Promise<OrgCapability[]> {
	if (ids.length === 0) return [];
	const orgCapabilities = coreTable(db, d1OrgCapabilities);
	return db
		.select()
		.from(orgCapabilities)
		.where(
			and(
				eq(orgCapabilities.organizationId, organizationId),
				anyIds(db, orgCapabilities.id, ids),
			),
		);
}

export async function getCapabilityBySlug(
	db: DbQueryClient,
	organizationId: string,
	slug: string,
): Promise<OrgCapability | undefined> {
	const orgCapabilities = coreTable(db, d1OrgCapabilities);
	const rows = await db
		.select()
		.from(orgCapabilities)
		.where(
			and(
				eq(orgCapabilities.organizationId, organizationId),
				eq(orgCapabilities.slug, slug),
			),
		);
	return rows[0];
}

export async function listCapabilities(
	db: DbQueryClient,
	options: ListCapabilitiesOptions,
): Promise<{ data: OrgCapability[]; total: number }> {
	const orgCapabilities = coreTable(db, d1OrgCapabilities);
	const { limit = 50, offset = 0 } = options;

	const conditions = [
		eq(orgCapabilities.organizationId, options.organizationId),
	];
	if (options.status) {
		conditions.push(eq(orgCapabilities.status, options.status));
	}
	if (options.paceLayer) {
		conditions.push(eq(orgCapabilities.paceLayer, options.paceLayer));
	}
	if (options.parentId !== undefined) {
		conditions.push(
			options.parentId === null
				? isNull(orgCapabilities.parentId)
				: eq(orgCapabilities.parentId, options.parentId),
		);
	}

	const whereClause = and(...conditions);
	const data = await db
		.select()
		.from(orgCapabilities)
		.where(whereClause)
		.orderBy(asc(orgCapabilities.name), asc(orgCapabilities.id))
		.limit(limit)
		.offset(offset);
	const total = await db.$count(orgCapabilities, whereClause);

	return { data, total };
}

// ============================================================================
// Capabilities — Write
// ============================================================================

export async function createCapability(
	db: DbQueryClient,
	params: CreateCapabilityParams,
): Promise<OrgCapability> {
	const orgCapabilities = coreTable(db, d1OrgCapabilities);
	if (params.parentId) {
		const parent = await assertValidParent(
			db,
			params.organizationId,
			params.parentId,
		);
		const parentDepth = await capabilityDepth(db, parent);
		if (parentDepth + 1 > MAX_CAPABILITY_DEPTH) {
			throw new CapabilityDepthError(
				`Capability tree depth is capped at ${MAX_CAPABILITY_DEPTH}; parent "${parent.slug}" is already at depth ${parentDepth}`,
			);
		}
	}

	const rows = await db
		.insert(orgCapabilities)
		.values({
			id: params.id,
			organizationId: params.organizationId,
			parentId: params.parentId ?? null,
			name: params.name,
			slug: params.slug,
			description: params.description ?? null,
			valueStream: params.valueStream ?? null,
			paceLayer: params.paceLayer,
			maturityScore: params.maturityScore ?? null,
			status: "active",
			createdAt: params.createdAt,
		})
		.returning();
	return rows[0]!;
}

export async function updateCapability(
	db: DbQueryClient,
	id: string,
	params: UpdateCapabilityParams,
): Promise<OrgCapability | undefined> {
	const orgCapabilities = coreTable(db, d1OrgCapabilities);
	const existing = await getCapabilityById(db, id);
	if (!existing) return undefined;

	if (params.parentId !== undefined && params.parentId !== existing.parentId) {
		if (params.parentId !== null) {
			if (params.parentId === id) {
				throw new CapabilityParentError(
					"A capability cannot be its own parent",
				);
			}
			const parent = await assertValidParent(
				db,
				existing.organizationId,
				params.parentId,
			);
			// Cycle guard: the new parent must not live inside this subtree.
			const descendants = await subtreeIds(db, id);
			if (descendants.includes(params.parentId)) {
				throw new CapabilityParentError(
					"Cannot move a capability under its own descendant",
				);
			}
			// Depth guard including the moved subtree's height.
			const parentDepth = await capabilityDepth(db, parent);
			const height = await subtreeHeight(db, id);
			if (parentDepth + height > MAX_CAPABILITY_DEPTH) {
				throw new CapabilityDepthError(
					`Move rejected: depth ${parentDepth + height} would exceed the ${MAX_CAPABILITY_DEPTH}-level ceiling (parent depth ${parentDepth} + subtree height ${height})`,
				);
			}
		}
	}

	const set: Record<string, unknown> = { updatedAt: params.updatedAt };
	if (params.name !== undefined) set.name = params.name;
	if (params.slug !== undefined) set.slug = params.slug;
	if (params.description !== undefined) set.description = params.description;
	if (params.valueStream !== undefined) set.valueStream = params.valueStream;
	if (params.paceLayer !== undefined) set.paceLayer = params.paceLayer;
	if (params.maturityScore !== undefined) {
		set.maturityScore = params.maturityScore;
	}
	if (params.parentId !== undefined) set.parentId = params.parentId;

	const rows = await db
		.update(orgCapabilities)
		.set(set)
		.where(eq(orgCapabilities.id, id))
		.returning();
	return rows[0];
}

/**
 * Soft-archive a capability AND its subtree (audit-preserving — rows and
 * links stay queryable; tree/coverage default to active nodes only).
 * Returns every row transitioned by this call.
 */
export async function archiveCapabilitySubtree(
	db: DbQueryClient,
	id: string,
	archivedAt: string,
): Promise<OrgCapability[]> {
	const orgCapabilities = coreTable(db, d1OrgCapabilities);
	const ids = await subtreeIds(db, id);
	if (ids.length === 0) return [];
	return db
		.update(orgCapabilities)
		.set({ status: "archived", archivedAt, updatedAt: archivedAt })
		.where(
			and(
				anyIds(db, orgCapabilities.id, ids),
				eq(orgCapabilities.status, "active"),
			),
		)
		.returning();
}
