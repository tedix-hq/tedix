import { and, eq } from "drizzle-orm";
import { coreTable } from "../core-store/client";
import type { DbQueryClient } from "../query-client";
import { apps as d1Apps } from "../schema/apps";
import {
	type CapabilityLink,
	type CapabilityLinkKind,
	capabilityLinks as d1CapabilityLinks,
	orgCapabilities as d1OrgCapabilities,
} from "../schema/capabilities";
import { skillEntries as d1SkillEntries } from "../schema/cognitive";
import { externalAgentPrincipals as d1ExternalAgentPrincipals } from "../schema/external-agent-identity";
import { tediObjectives as d1TediObjectives } from "../schema/tedi-objectives";
import { tedis as d1Tedis } from "../schema/tedis";
import { CapabilityLinkEntityError } from "./capability-errors";

export async function hasActiveCapabilityLink(
	db: DbQueryClient,
	params: {
		organizationId: string;
		slug: string;
		entityKind: CapabilityLinkKind;
		entityId: string;
	},
): Promise<boolean> {
	const links = coreTable(db, d1CapabilityLinks);
	const capabilities = coreTable(db, d1OrgCapabilities);
	const [link] = await db
		.select({ capabilityId: links.capabilityId })
		.from(links)
		.innerJoin(capabilities, eq(capabilities.id, links.capabilityId))
		.where(
			and(
				eq(links.organizationId, params.organizationId),
				eq(links.entityKind, params.entityKind),
				eq(links.entityId, params.entityId),
				eq(capabilities.organizationId, params.organizationId),
				eq(capabilities.slug, params.slug),
				eq(capabilities.status, "active"),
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
	const capabilityLinks = coreTable(db, d1CapabilityLinks);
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
	const capabilityLinks = coreTable(db, d1CapabilityLinks);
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
			const externalAgentPrincipals = coreTable(db, d1ExternalAgentPrincipals);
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
			const skillEntries = coreTable(db, d1SkillEntries);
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
			const tedis = coreTable(db, d1Tedis);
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
			const tediObjectives = coreTable(db, d1TediObjectives);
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
			const apps = coreTable(db, d1Apps);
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
