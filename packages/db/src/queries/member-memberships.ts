import { coreTable } from "../core-store/client";
import { jsonRead, booleanValue } from "../core-store/dialect";
import type { DbClient } from "../client";
import type { DbQueryClient } from "../query-client";
import { apps as d1Apps } from "../schema/apps";
import { organizationMembers as d1OrganizationMembers } from "../schema/organization-members";
import { tedis as d1Tedis } from "../schema/tedis";
import { chunkForBoundParams } from "../utils/batch";
import { isOrganizationOffboarding } from "./organizations/policy";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import type {
	MemberRole,
	MemberStatus,
	OrganizationMember,
} from "../schema/organization-members";

/**
 * Get all members of an organization
 *
 * @param db - Database client
 * @param organizationId - Organization ID
 * @param opts - Filter options
 */
export async function getMembersByOrganization(
	db: DbQueryClient,
	organizationId: string,
	opts?: {
		status?: MemberStatus;
		role?: MemberRole;
		limit?: number;
		offset?: number;
	},
): Promise<OrganizationMember[]> {
	const organizationMembers = coreTable(db, d1OrganizationMembers);

	return db
		.select()
		.from(organizationMembers)
		.where(memberFilters(organizationMembers, organizationId, opts))
		.orderBy(desc(organizationMembers.createdAt))
		.limit(opts?.limit ?? 100)
		.offset(opts?.offset ?? 0);
}

export async function countMembersByOrganization(
	db: DbQueryClient,
	organizationId: string,
	opts?: { status?: MemberStatus; role?: MemberRole },
): Promise<number> {
	const organizationMembers = coreTable(db, d1OrganizationMembers);
	return db.$count(
		organizationMembers,
		memberFilters(organizationMembers, organizationId, opts),
	);
}

function memberFilters(
	organizationMembers: typeof d1OrganizationMembers,
	organizationId: string,
	opts?: { status?: MemberStatus; role?: MemberRole },
) {
	const conditions = [eq(organizationMembers.organizationId, organizationId)];

	if (opts?.status) {
		conditions.push(eq(organizationMembers.status, opts.status));
	}

	if (opts?.role) {
		conditions.push(eq(organizationMembers.role, opts.role));
	}

	return and(...conditions);
}

/**
 * Get all organizations a user belongs to
 * Used for showing user's org list after login
 *
 * @param db - Database client
 * @param descopeUserId - Descope user ID
 * @param opts - Filter options
 */
export async function getUserOrganizationMemberships(
	db: DbClient,
	descopeUserId: string,
	opts?: { activeOnly?: boolean },
): Promise<
	Array<{
		member: OrganizationMember;
		organizationId: string;
		organizationName: string;
		organizationSlug: string;
		organizationLogoUrl: string | null;
		organizationType: "personal" | "organization";
		descopeTenantId: string | null;
		appsCount: number | null;
		tediCount: number;
	}>
> {
	const tedis = coreTable(db, d1Tedis);
	const rows = await db.query.organizationMembers.findMany({
		where: opts?.activeOnly
			? { descopeUserId, status: "active" }
			: { descopeUserId },
		with: { organization: true },
		orderBy: { lastActiveAt: "desc" },
	});
	const organizationIds = rows
		.map((row) => row.organization?.id)
		.filter((id): id is string => Boolean(id));
	const tediCounts: Array<{ organizationId: string; total: number }> = [];
	// D1 caps bound parameters at 100 per statement; chunk the org IN() list.
	// Each org id lands in exactly one chunk, so the per-org GROUP BY rows
	// merge without double counting.
	for (const chunk of chunkForBoundParams(organizationIds, 50)) {
		tediCounts.push(
			...(await db
				.select({
					organizationId: tedis.organizationId,
					total: sql<number>`count(*)`.as("total"),
				})
				.from(tedis)
				// Retired tedis keep their row (and their memory) but are not
				// workers the org still operates, so they must not inflate the
				// per-organization headcount shown to members.
				.where(
					and(inArray(tedis.organizationId, chunk), isNull(tedis.retiredAt)),
				)
				.groupBy(tedis.organizationId)),
		);
	}
	const tediCountByOrganizationId = new Map(
		tediCounts.map((row) => [row.organizationId, Number(row.total) || 0]),
	);

	// Skip members whose organization no longer exists or is being offboarded
	// (cancelled or retired), then map to the return shape.
	const results = [];
	for (const row of rows) {
		const { organization, ...member } = row;
		if (!organization || isOrganizationOffboarding(organization.metadata))
			continue;

		results.push({
			member,
			organizationId: organization.id,
			organizationName: organization.name,
			organizationSlug: organization.slug,
			organizationLogoUrl: organization.logoUrl ?? null,
			organizationType: (organization.type ?? "organization") as
				| "personal"
				| "organization",
			descopeTenantId: organization.descopeTenantId ?? null,
			appsCount: organization.appsCount ?? null,
			tediCount: tediCountByOrganizationId.get(organization.id) ?? 0,
		});
	}

	return results;
}

/**
 * List the caller's active memberships whose organizations explicitly enable
 * the Tedix OS. This is the apex launcher's source of truth: wildcard
 * DNS makes every slug resolvable, so membership alone is insufficient and an
 * unprovisioned organization must never be offered as an OS destination.
 *
 * The result deliberately excludes gateway, billing, and operational fields.
 * The launcher needs identity plus a canonical hostname slug and nothing else.
 */
export async function getUserOsMemberships(
	db: DbClient,
	descopeUserId: string,
): Promise<
	Array<{
		organizationId: string;
		organizationName: string;
		organizationSlug: string;
		organizationLogoUrl: string | null;
	}>
> {
	const rows = await db.query.organizationMembers.findMany({
		where: { descopeUserId, status: "active" },
		with: { organization: true },
		orderBy: { lastActiveAt: "desc" },
	});

	return rows.flatMap((row) => {
		const organization = row.organization;
		if (
			!organization ||
			isOrganizationOffboarding(organization.metadata) ||
			organization.features?.os !== true
		)
			return [];
		return [
			{
				organizationId: organization.id,
				organizationName: organization.name,
				organizationSlug: organization.slug,
				organizationLogoUrl: organization.logoUrl ?? null,
			},
		];
	});
}

/**
 * Resolve each organization's org-wide unified MCP gateway app (the Code Mode
 * aggregator), keyed by organization id. The gateway is an `apps` row whose own
 * slug becomes `{slug}.mcp.<domain>` — it is NOT derivable from the org slug
 * (e.g. org "acme-s-workspace-1a2b3c" → gateway "acme-unified"). It is
 * distinguished from per-tool proxy apps (which also set `aggregateApps` +
 * `authMode:"authenticated"`) by `codeMode === true`; when an org has several
 * candidates a `-unified` slug wins the tie-break.
 *
 * Returns the aggregator's slug + customMcpDomain so the API layer (which knows
 * the environment's MCP domain) can build the full gateway URL.
 */
export async function getOrganizationAggregatorGateways(
	db: DbClient,
	organizationIds: string[],
): Promise<Map<string, { slug: string; customMcpDomain: string | null }>> {
	const apps = coreTable(db, d1Apps);
	const result = new Map<
		string,
		{ slug: string; customMcpDomain: string | null }
	>();
	if (organizationIds.length === 0) return result;
	const selectChunk = (chunk: string[]) =>
		db
			.select({
				organizationId: apps.organizationId,
				slug: apps.slug,
				customMcpDomain: apps.customMcpDomain,
				metadata: apps.metadata,
			})
			.from(apps)
			.where(
				and(
					inArray(apps.organizationId, chunk),
					// Narrow in SQL to rows the checks below can accept. Without it every
					// call returned each app's full metadata (164 rows a call for some
					// users, about 17k calls in 2 h on 21 Nov 2026) only to discard
					// all but one per organization.
					eq(
						jsonRead(db, apps.metadata, ["mcpConfig", "authMode"]),
						"authenticated",
					),
					eq(
						jsonRead(db, apps.metadata, ["mcpConfig", "codeMode"], "boolean"),
						booleanValue(db, true),
					),
				),
			);
	const rows: Awaited<ReturnType<typeof selectChunk>> = [];
	// D1 caps bound parameters at 100 per statement; chunk the org IN() list.
	for (const chunk of chunkForBoundParams([...new Set(organizationIds)], 50)) {
		rows.push(...(await selectChunk(chunk)));
	}
	const candidatesByOrg = new Map<
		string,
		Array<{ slug: string; customMcpDomain: string | null }>
	>();
	for (const row of rows) {
		if (!row.organizationId) continue;
		const mcpConfig = (
			row.metadata as { mcpConfig?: Record<string, unknown> } | null
		)?.mcpConfig;
		if (!mcpConfig || typeof mcpConfig !== "object") continue;
		const aggregateApps = (mcpConfig as { aggregateApps?: unknown })
			.aggregateApps;
		const aggregateTedis = (mcpConfig as { aggregateTedis?: unknown })
			.aggregateTedis;
		const isUnifiedGateway =
			(mcpConfig as { authMode?: unknown }).authMode === "authenticated" &&
			(mcpConfig as { codeMode?: unknown }).codeMode === true &&
			((Array.isArray(aggregateApps) && aggregateApps.length > 0) ||
				(Array.isArray(aggregateTedis) && aggregateTedis.length > 0) ||
				row.slug.endsWith("-unified"));
		if (!isUnifiedGateway) continue;
		const list = candidatesByOrg.get(row.organizationId) ?? [];
		list.push({ slug: row.slug, customMcpDomain: row.customMcpDomain ?? null });
		candidatesByOrg.set(row.organizationId, list);
	}
	for (const [organizationId, candidates] of candidatesByOrg) {
		const chosen =
			candidates.find((c) => c.slug.endsWith("-unified")) ?? candidates[0];
		if (chosen) result.set(organizationId, chosen);
	}
	return result;
}
