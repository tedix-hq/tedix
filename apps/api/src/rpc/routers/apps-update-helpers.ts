import type { DbClient } from "@tedix/db/client";
import { getAppById } from "@tedix/db/queries/app-records";
import { getAppBySlugForOrg } from "@tedix/db/queries/apps";
import { createError, ErrorCodes } from "../orpc";

// UUID pattern used to distinguish ID from slug
const UUID_RE =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Resolve an app by UUID or slug, scoped to the caller's org.
 * Throws NOT_FOUND or FORBIDDEN if the app cannot be accessed.
 */
export async function requireAppByIdOrSlug(
	db: DbClient,
	orgId: string,
	appIdOrSlug: string,
) {
	const app = UUID_RE.test(appIdOrSlug)
		? await getAppById(db, appIdOrSlug)
		: await getAppBySlugForOrg(db, appIdOrSlug, orgId);

	if (!app) {
		throw createError(ErrorCodes.NOT_FOUND, "App not found");
	}
	if (!app.organizationId || app.organizationId !== orgId) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"You do not have access to this app",
		);
	}
	return app;
}

/**
 * Warn (don't reject) if guidanceSkillApps contains a slug that doesn't match
 * any aggregateApps entry. Materialized project apps should be referenced by
 * their explicit aggregate slug (for example "firecrawl-tedix").
 */
export function warnGuidanceSkillAppsMismatch(
	metadata: unknown,
	appLabel: string,
): void {
	if (!metadata || typeof metadata !== "object") return;
	const mcpConfig = (metadata as Record<string, unknown>).mcpConfig;
	if (!mcpConfig || typeof mcpConfig !== "object") return;
	const mc = mcpConfig as Record<string, unknown>;
	const guidance = mc.guidanceSkillApps;
	const aggregates = mc.aggregateApps;
	if (!Array.isArray(guidance) || guidance.length === 0) return;
	if (!Array.isArray(aggregates) || aggregates.length === 0) return;

	const aggregateSlugs = new Set<string>();
	for (const entry of aggregates) {
		if (entry && typeof entry === "object") {
			const slug = (entry as Record<string, unknown>).slug;
			if (typeof slug === "string") aggregateSlugs.add(slug);
		}
	}

	const unknown: string[] = [];
	for (const g of guidance) {
		if (typeof g !== "string") continue;
		if (aggregateSlugs.has(g)) continue;
		// Tolerate base-slug form: any aggregate slug that contains g as a hyphen-bounded segment.
		const matchesBase = [...aggregateSlugs].some(
			(s) =>
				s === g ||
				s.startsWith(`${g}-`) ||
				s.endsWith(`-${g}`) ||
				s.includes(`-${g}-`),
		);
		if (!matchesBase) unknown.push(g);
	}

	if (unknown.length > 0) {
		console.warn(
			`[apps.update] guidanceSkillApps for ${appLabel} contains slugs not present in aggregateApps: ` +
				`${unknown.join(", ")}. Valid aggregateApps slugs: ${[...aggregateSlugs].join(", ")}. ` +
				`Operators should align guidanceSkillApps with explicit aggregateApps slugs.`,
		);
	}
}
