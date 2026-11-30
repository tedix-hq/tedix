import { and, desc, eq, isNull, or } from "drizzle-orm";
import { memoizeD1InvocationRead } from "../../slow-query";
import type { DbClient } from "../../client";
import { policyPacks } from "../../schema/control-plane";
import { getPolicyPackById } from "./definitions";

/**
 * Capability resolution ("Let an organization set its own model routes and
 * keys", Work 2acc5d63). An organization inherits the platform publication or
 * owns a versioned override in the same `policy_packs` table; every publish
 * is a recorded revision. Callers pin the revision they resolved so a later
 * override cannot change what a run already selected.
 *
 * Reads are cached per (organization, capability, revision) for the enclosing
 * invocation via `memoizeD1InvocationRead`.
 */

/** Capability name -> owning policy-pack slug. */
const CAPABILITY_SLUGS = {
	"model-route": "model-routes",
	"tool-gateway": "tool-gateway",
} as const;
export type ControlPlaneCapability = keyof typeof CAPABILITY_SLUGS;

export interface ResolvedCapability {
	capability: ControlPlaneCapability;
	/** Who published the revision that answered: the tenant or the platform. */
	owner: "organization" | "platform";
	/** The exact `policy_packs.id` revision that answered. */
	revisionId: string;
	version: number;
	publishedAt: string | null;
	definition: Record<string, unknown> | null;
}

function activeHeadQuery(
	db: DbClient,
	params: { scope: "system" | "organization"; organizationId: string },
	slug: string,
) {
	const table = policyPacks;
	// Mirrors getPolicyPackBySlugForOrganization: system packs are meant to be
	// ownerless but the admin create path can stamp an owner — resolve global
	// OR this caller's own, never another tenant's.
	const ownership =
		params.scope === "organization"
			? eq(table.organizationId, params.organizationId)
			: or(
					isNull(table.organizationId),
					eq(table.organizationId, params.organizationId),
				);
	return db
		.select({
			id: table.id,
			version: table.version,
			status: table.status,
			publishedAt: table.publishedAt,
			definition: table.definition,
		})
		.from(table)
		.where(and(eq(table.scope, params.scope), eq(table.slug, slug), ownership))
		.orderBy(desc(table.version))
		.limit(1)
		.then(
			(
				rows: {
					id: string;
					version: number;
					status: string;
					publishedAt: string | null;
					definition: unknown;
				}[],
			) => rows[0] ?? null,
		);
}

/**
 * Resolve one capability for an organization.
 *
 * With `pinnedRevisionId` the answer is exactly that recorded revision — even
 * after the organization publishes a newer override or archives the pack, so
 * a run keeps its route — provided the revision belongs to this organization
 * or is a global system revision. Cross-organization pins resolve to `null`.
 *
 * Unpinned: the organization's active override head wins; otherwise the
 * global platform head; otherwise `null` (the caller keeps its built-in
 * platform default).
 */
export async function resolveCapability(
	db: DbClient,
	organizationId: string,
	capability: ControlPlaneCapability,
	pinnedRevisionId?: string | null,
): Promise<ResolvedCapability | null> {
	const slug = CAPABILITY_SLUGS[capability];
	if (!slug) return null;
	const key = `capability:${capability}:${organizationId}:${pinnedRevisionId ?? "head"}`;
	return memoizeD1InvocationRead(key, db.$client, async () => {
		if (pinnedRevisionId) {
			const pack = await getPolicyPackById(db, pinnedRevisionId);
			if (
				!pack ||
				pack.slug !== slug ||
				(pack.scope === "system"
					? pack.organizationId !== null &&
						pack.organizationId !== organizationId
					: pack.organizationId !== organizationId)
			)
				return null;
			return {
				capability,
				owner: pack.scope === "system" ? "platform" : "organization",
				revisionId: pack.id,
				version: pack.version,
				publishedAt: pack.publishedAt ?? null,
				definition: pack.definition as Record<string, unknown> | null,
			};
		}
		// The HEAD is the latest revision in the family — revisions keep their
		// status, so "reset to platform" is recorded as an archived head that
		// hides the earlier active revisions rather than deleting them.
		const orgHead = await activeHeadQuery(
			db,
			{ scope: "organization", organizationId },
			slug,
		);
		if (orgHead?.status === "active") {
			return {
				capability,
				owner: "organization",
				revisionId: orgHead.id,
				version: orgHead.version,
				publishedAt: orgHead.publishedAt ?? null,
				definition: orgHead.definition as Record<string, unknown> | null,
			};
		}
		const platformHead = await activeHeadQuery(
			db,
			{ scope: "system", organizationId },
			slug,
		);
		if (platformHead?.status !== "active") return null;
		return {
			capability,
			owner: "platform",
			revisionId: platformHead.id,
			version: platformHead.version,
			publishedAt: platformHead.publishedAt ?? null,
			definition: platformHead.definition as Record<string, unknown> | null,
		};
	});
}
