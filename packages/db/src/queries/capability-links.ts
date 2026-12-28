import { and, eq } from "drizzle-orm";
import type { DbQueryClient } from "../query-client";
import {
	type CapabilityLink,
	type CapabilityLinkKind,
} from "../schema/capabilities";
import { CapabilityLinkEntityError } from "./capability-errors";
import { apps } from "../schema-pg/tables/access";
import { externalAgentPrincipals } from "../schema-pg/tables/external-agents";
import { capabilityLinks, orgCapabilities } from "../schema-pg/tables/mcp";
import { skillEntries } from "../schema-pg/tables/skills";
import { tediObjectives, tedis } from "../schema-pg/tables/tedis";

export async function hasActiveCapabilityLink(
	db: DbQueryClient,
	params: {
		organizationId: string;
		slug: string;
		entityKind: CapabilityLinkKind;
		entityId: string;
	},
): Promise<boolean> {
	const [link] = await db
		.select({ capabilityId: capabilityLinks.capabilityId })
		.from(capabilityLinks)
		.innerJoin(
			orgCapabilities,
			eq(orgCapabilities.id, capabilityLinks.capabilityId),
		)
		.where(
			and(
				eq(capabilityLinks.organizationId, params.organizationId),
				eq(capabilityLinks.entityKind, params.entityKind),
				eq(capabilityLinks.entityId, params.entityId),
				eq(orgCapabilities.organizationId, params.organizationId),
				eq(orgCapabilities.slug, params.slug),
				eq(orgCapabilities.status, "active"),
			),
		)
		.limit(1);
	return Boolean(link);
}

// ============================================================================
// Links — Write (idempotent)
// ============================================================================

export interface LinkCapabilityParams {
	id: string;
	capabilityId: string;
	organizationId: string;
	entityKind: CapabilityLinkKind;
	entityId: string;
	createdAt: string;
	/**
	 * Escape hatch for trusted bulk seeding where every target was already
	 * verified in batch. Default path validates the target exists in this org.
	 */
	skipEntityValidation?: true;
}

/**
 * Idempotent link: re-linking an already linked (capability, kind, entity)
 * triple returns the existing row with `created: false`.
 *
 * Validates the link target (existence + same org) HERE, not only in the
 * router — a dangling capability_links row silently corrupts coverage and
 * unmapped reports for every caller, so the invariant lives with the write.
 * Throws {@link CapabilityLinkEntityError}; pass `skipEntityValidation: true`
 * only for trusted bulk seeding.
 */
export async function linkCapability(
	db: DbQueryClient,
	params: LinkCapabilityParams,
): Promise<{ link: CapabilityLink; created: boolean }> {
	if (!params.skipEntityValidation) {
		const resolution = await resolveLinkEntity(
			db,
			params.organizationId,
			params.entityKind,
			params.entityId,
		);
		if (!resolution.ok) {
			throw new CapabilityLinkEntityError(
				resolution.reason,
				resolution.reason === "not_found"
					? `${params.entityKind} ${params.entityId} not found`
					: `${params.entityKind} ${params.entityId} belongs to a different organization`,
			);
		}
	}
	const inserted = await db
		.insert(capabilityLinks)
		.values({
			id: params.id,
			capabilityId: params.capabilityId,
			organizationId: params.organizationId,
			entityKind: params.entityKind,
			entityId: params.entityId,
			createdAt: params.createdAt,
		})
		.onConflictDoNothing({
			target: [
				capabilityLinks.capabilityId,
				capabilityLinks.entityKind,
				capabilityLinks.entityId,
			],
		})
		.returning();
	if (inserted.length > 0) return { link: inserted[0]!, created: true };

	const existing = await db
		.select()
		.from(capabilityLinks)
		.where(
			and(
				eq(capabilityLinks.capabilityId, params.capabilityId),
				eq(capabilityLinks.entityKind, params.entityKind),
				eq(capabilityLinks.entityId, params.entityId),
			),
		);
	return { link: existing[0]!, created: false };
}

/** Idempotent unlink: returns false when the link did not exist. */
export async function unlinkCapability(
	db: DbQueryClient,
	params: {
		capabilityId: string;
		entityKind: CapabilityLinkKind;
		entityId: string;
	},
): Promise<boolean> {
	const rows = await db
		.delete(capabilityLinks)
		.where(
			and(
				eq(capabilityLinks.capabilityId, params.capabilityId),
				eq(capabilityLinks.entityKind, params.entityKind),
				eq(capabilityLinks.entityId, params.entityId),
			),
		)
		.returning();
	return rows.length > 0;
}

export type LinkEntityResolution =
	| { ok: true }
	| { ok: false; reason: "not_found" | "wrong_org" };

/**
 * Kind-specific existence + org check for a link target. Every kind (skill,
 * app, tedi, objective) must exist and belong to the capability's org.
 */
async function resolveLinkEntity(
	db: DbQueryClient,
	organizationId: string,
	entityKind: CapabilityLinkKind,
	entityId: string,
): Promise<LinkEntityResolution> {
	switch (entityKind) {
		case "external_agent": {
			const rows = await db
				.select({
					organizationId: externalAgentPrincipals.organizationId,
					status: externalAgentPrincipals.status,
				})
				.from(externalAgentPrincipals)
				.where(eq(externalAgentPrincipals.id, entityId));
			if (!rows[0] || rows[0].status !== "active")
				return { ok: false, reason: "not_found" };
			if (rows[0].organizationId !== organizationId)
				return { ok: false, reason: "wrong_org" };
			return { ok: true };
		}
		case "skill": {
			const rows = await db
				.select({ organizationId: skillEntries.organizationId })
				.from(skillEntries)
				.where(eq(skillEntries.id, entityId));
			if (!rows[0]) return { ok: false, reason: "not_found" };
			if (rows[0].organizationId !== organizationId)
				return { ok: false, reason: "wrong_org" };
			return { ok: true };
		}
		case "tedi": {
			const rows = await db
				.select({ organizationId: tedis.organizationId })
				.from(tedis)
				.where(eq(tedis.id, entityId));
			if (!rows[0]) return { ok: false, reason: "not_found" };
			if (rows[0].organizationId !== organizationId)
				return { ok: false, reason: "wrong_org" };
			return { ok: true };
		}
		case "objective": {
			const rows = await db
				.select({ orgId: tediObjectives.orgId })
				.from(tediObjectives)
				.where(eq(tediObjectives.id, entityId));
			if (!rows[0]) return { ok: false, reason: "not_found" };
			if (rows[0].orgId !== organizationId)
				return { ok: false, reason: "wrong_org" };
			return { ok: true };
		}
		case "app": {
			const rows = await db
				.select({ organizationId: apps.organizationId })
				.from(apps)
				.where(eq(apps.id, entityId));
			if (!rows[0]) return { ok: false, reason: "not_found" };
			if (rows[0].organizationId !== organizationId)
				return { ok: false, reason: "wrong_org" };
			return { ok: true };
		}
	}
}
