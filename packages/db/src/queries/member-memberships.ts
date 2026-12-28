import {
	isMemberSubject,
	memberSubjectExtra,
	memberWithSubject,
} from "./member-subject";
import { apps, organizationMembers } from "../schema-pg/tables/access";
import { tedis } from "../schema-pg/tables/tedis";
import type { DbClient } from "../client";
import type { DbQueryClient } from "../query-client";
import { containsWords, pgTextArray } from "../core-store/pg-sql";
import { pickUnifiedGateway } from "../utils/unified-gateway";
import { isOrganizationOffboarding } from "./organizations/policy";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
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
		search?: string;
		limit?: number;
		offset?: number;
	},
): Promise<OrganizationMember[]> {
	return db
		.select(memberWithSubject)
		.from(organizationMembers)
		.where(memberFilters(organizationId, opts))
		.orderBy(desc(organizationMembers.createdAt))
		.limit(opts?.limit ?? 100)
		.offset(opts?.offset ?? 0);
}

export async function countMembersByOrganization(
	db: DbQueryClient,
	organizationId: string,
	opts?: { status?: MemberStatus; role?: MemberRole; search?: string },
): Promise<number> {
	return db.$count(organizationMembers, memberFilters(organizationId, opts));
}

function memberFilters(
	organizationId: string,
	opts?: { status?: MemberStatus; role?: MemberRole; search?: string },
) {
	const conditions = [eq(organizationMembers.organizationId, organizationId)];

	if (opts?.status) {
		conditions.push(eq(organizationMembers.status, opts.status));
	}

	if (opts?.role) {
		conditions.push(eq(organizationMembers.role, opts.role));
	}

	if (opts?.search) {
		conditions.push(
			...containsWords(
				sql`lower(coalesce(${organizationMembers.name}, '') || ' ' || ${organizationMembers.email})`,
				opts.search,
			),
		);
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
	const rows = await db.query.organizationMembers.findMany({
		where: {
			...(opts?.activeOnly ? { status: "active" as const } : {}),
			RAW: (member) => isMemberSubject(member.userId, descopeUserId),
		},
		extras: memberSubjectExtra,
		with: { organization: true },
		orderBy: (member) => sql`${member.lastActiveAt} desc nulls last`,
	});
	const organizationIds = rows
		.map((row) => row.organization?.id)
		.filter((id): id is string => Boolean(id));
	const tediCounts = await db
		.select({
			organizationId: tedis.organizationId,
			total: sql<number>`count(*)`.as("total"),
		})
		.from(tedis)
		// Retired tedis keep their row (and their memory) but are not
		// workers the org still operates, so they must not inflate the
		// per-organization headcount shown to members.
		.where(
			and(
				sql`${tedis.organizationId} = ANY(${pgTextArray(organizationIds)}::text[])`,
				isNull(tedis.retiredAt),
			),
		)
		.groupBy(tedis.organizationId);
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
		where: {
			status: "active",
			RAW: (member) => isMemberSubject(member.userId, descopeUserId),
		},
		with: { organization: true },
		orderBy: (member) => sql`${member.lastActiveAt} desc nulls last`,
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

interface OrganizationGateway {
	slug: string;
	customMcpDomain: string | null;
	mcpServerId: string | null;
}

/**
 * Resolve each organization's org-wide unified MCP gateway app (the Code Mode
 * aggregator), keyed by organization id. The gateway is an `apps` row whose own
 * slug becomes `{slug}.mcp.<domain>` — it is NOT derivable from the org slug
 * (e.g. org "acme-s-workspace-1a2b3c" → gateway "acme-unified").
 * `pickUnifiedGateway` decides which app it is.
 *
 * Returns the aggregator's slug + customMcpDomain so the API layer (which knows
 * the environment's MCP domain) can build the full gateway URL. `mcpServerId`
 * is its registration at the identity provider; null when it has none, or when
 * the gateway publishes its own sign-in metadata instead of the provider's.
 */
export async function getOrganizationAggregatorGateways(
	db: DbClient,
	organizationIds: string[],
): Promise<Map<string, OrganizationGateway>> {
	const result = new Map<string, OrganizationGateway>();
	if (organizationIds.length === 0) return result;
	const rows = await db
		.select({
			organizationId: apps.organizationId,
			slug: apps.slug,
			customMcpDomain: apps.customMcpDomain,
			metadata: apps.metadata,
		})
		.from(apps)
		.where(
			and(
				sql`${apps.organizationId} = ANY(${pgTextArray(organizationIds)}::text[])`,
				// Narrow in SQL to rows the checks below can accept. Without it every
				// call returned each app's full metadata (164 rows a call for some
				// users, about 17k calls in 2 h on 21 Nov 2026) only to discard
				// all but one per organization.
				eq(sql`${apps.metadata} #>> '{mcpConfig,authMode}'`, "authenticated"),
				sql`${apps.metadata} #> '{mcpConfig,codeMode}' = 'true'::jsonb`,
			),
		);
	for (const organizationId of organizationIds) {
		const gateway = pickUnifiedGateway(
			rows.filter((row) => row.organizationId === organizationId),
		);
		if (!gateway) continue;
		const config = gateway.metadata?.mcpConfig;
		const mcpServerId = config?.protectedResourceMetadata
			? null
			: config?.descopeResourceId;
		result.set(organizationId, {
			slug: gateway.slug,
			customMcpDomain: gateway.customMcpDomain ?? null,
			mcpServerId: typeof mcpServerId === "string" ? mcpServerId : null,
		});
	}
	return result;
}
