import { readIdentityRoutingValue } from "../identity-routing-cache";
import { normalizeStoredJsonText } from "../utils/json";
/**
 * Organization Member Query Helpers
 * Database queries for team membership and RBAC
 *
 * Members link to canonical users via userId. Descope subjects remain on the
 * adapter edge for invitations and migration fallback.
 */

import { coreTable } from "../core-store/client";
import { jsonRead, booleanValue } from "../core-store/dialect";
import { and, desc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import type { DbClient } from "../client";
import type { DbQueryClient } from "../query-client";
import { apps as d1Apps } from "../schema/apps";
import type {
	MemberRole,
	MemberStatus,
	NewOrganizationMember,
	OrganizationMember,
} from "../schema/organization-members";
import { organizationMembers as d1OrganizationMembers } from "../schema/organization-members";
import { organizations as d1Organizations } from "../schema/organizations";
import { tedis as d1Tedis } from "../schema/tedis";
import { chunkForBoundParams } from "../utils/batch";
import { isOrganizationOffboarding } from "./organizations";
import type { OrganizationPermission } from "@tedix/api-contract/schemas/user-settings";

// ============================================================================
// Read Operations
// ============================================================================

/**
 * Get member by ID
 *
 * @param db - Database client
 * @param id - Member ID
 */
export async function getMemberById(
	db: DbClient,
	id: string,
): Promise<OrganizationMember | undefined> {
	return db.query.organizationMembers.findFirst({ where: { id } });
}

export async function getMemberByIdForOrganization(
	db: DbClient,
	input: { organizationId: string; memberId: string },
): Promise<OrganizationMember | undefined> {
	return db.query.organizationMembers.findFirst({
		where: { id: input.memberId, organizationId: input.organizationId },
	});
}

/**
 * Get member by organization and Descope user ID
 * Primary lookup for checking user membership
 *
 * @param db - Database client
 * @param organizationId - Organization ID
 * @param descopeUserId - Descope user ID
 */
export async function getMemberByUserId(
	db: DbClient,
	organizationId: string,
	descopeUserId: string,
): Promise<OrganizationMember | undefined> {
	return readIdentityRoutingValue(
		db,
		["member-subject", organizationId, descopeUserId],
		async () => {
			return db.query.organizationMembers.findFirst({
				where: { organizationId, descopeUserId },
			});
		},
	);
}

/** Minimal live membership check for resource-bound app actions. */
export async function getMemberAccessByUserId(
	db: DbQueryClient,
	organizationId: string,
	descopeUserId: string,
) {
	const organizationMembers = coreTable(db, d1OrganizationMembers);
	const rows = await db
		.select({
			role: organizationMembers.role,
			status: organizationMembers.status,
			userId: organizationMembers.userId,
		})
		.from(organizationMembers)
		.where(
			and(
				eq(organizationMembers.organizationId, organizationId),
				eq(organizationMembers.descopeUserId, descopeUserId),
			),
		)
		.limit(1);
	return rows[0];
}

/** A member's display name, when they have one. */
export async function getMemberNameByUserId(
	db: DbQueryClient,
	organizationId: string,
	descopeUserId: string,
): Promise<string | null> {
	const organizationMembers = coreTable(db, d1OrganizationMembers);
	const rows = await db
		.select({ name: organizationMembers.name })
		.from(organizationMembers)
		.where(
			and(
				eq(organizationMembers.organizationId, organizationId),
				eq(organizationMembers.descopeUserId, descopeUserId),
			),
		)
		.limit(1);
	return rows[0]?.name?.trim() || null;
}

/**
 * Active member of an organization by normalized email. Used by inbound email
 * sender trust: a verified member address is a trusted correspondent.
 */
export async function getActiveMemberByEmail(
	db: DbClient,
	organizationId: string,
	email: string,
): Promise<OrganizationMember | undefined> {
	return db.query.organizationMembers.findFirst({
		where: {
			organizationId,
			email: email.trim().toLowerCase(),
			status: "active",
		},
	});
}

/**
 * One statement for a user's memberships in a bounded set of Descope tenants:
 * non-retired organizations joined to that user's member rows. Callers decide
 * which statuses grant access. Replaces a per-tenant org-then-member lookup on
 * the live MCP grant path. `inboundClientPolicyJson` is the organization's
 * stored inbound OAuth client policy as JSON text with sorted keys, unvalidated.
 */
export async function getMembershipsByDescopeTenants(
	db: DbClient,
	descopeTenantIds: string[],
	descopeUserId: string,
): Promise<
	Array<{
		organizationId: string;
		descopeTenantId: string;
		status: OrganizationMember["status"];
		inboundClientPolicyJson: string | null;
	}>
> {
	const organizationMembers = coreTable(db, d1OrganizationMembers);
	const organizations = coreTable(db, d1Organizations);
	const tenantIds = [...new Set(descopeTenantIds)];
	if (tenantIds.length === 0) return [];
	const rows: Array<{
		organizationId: string;
		descopeTenantId: string | null;
		status: OrganizationMember["status"];
		inboundClientPolicyJson: string | null;
	}> = [];
	// D1 caps bound parameters at 100 per statement.
	for (const chunk of chunkForBoundParams(tenantIds, 50)) {
		rows.push(
			...(await db
				.select({
					organizationId: organizations.id,
					descopeTenantId: organizations.descopeTenantId,
					status: organizationMembers.status,
					inboundClientPolicyJson: sql<
						string | null
					>`${jsonRead(db, organizations.metadata, ["mcpInboundClientPolicy"])}`,
				})
				.from(organizations)
				.innerJoin(
					organizationMembers,
					and(
						eq(organizationMembers.organizationId, organizations.id),
						eq(organizationMembers.descopeUserId, descopeUserId),
					),
				)
				.where(
					and(
						inArray(organizations.descopeTenantId, chunk),
						isNull(jsonRead(db, organizations.metadata, ["retiredAt"])),
					),
				)),
		);
	}
	return rows.flatMap(({ descopeTenantId, ...row }) =>
		descopeTenantId
			? [
					{
						...row,
						descopeTenantId,
						inboundClientPolicyJson: normalizeStoredJsonText(
							row.inboundClientPolicyJson,
						),
					},
				]
			: [],
	);
}

/** Resolve membership by the stable Tedix user id, independent of provider. */
export async function getMemberByCanonicalUserId(
	db: DbClient,
	organizationId: string,
	userId: string,
): Promise<OrganizationMember | undefined> {
	return readIdentityRoutingValue(
		db,
		["member-user", organizationId, userId],
		async () => {
			return db.query.organizationMembers.findFirst({
				where: { organizationId, userId },
			});
		},
	);
}

/** Names are resolved inside the same organization, including off-page people. */
export async function listMemberRepresentatives(
	db: DbClient,
	organizationId: string,
	userIds: string[],
) {
	const organizationMembers = coreTable(db, d1OrganizationMembers);
	const rows: { userId: string | null; name: string | null; email: string }[] =
		[];
	for (const ids of chunkForBoundParams([...new Set(userIds)], 50)) {
		rows.push(
			...(await db
				.select({
					userId: organizationMembers.userId,
					name: organizationMembers.name,
					email: organizationMembers.email,
				})
				.from(organizationMembers)
				.where(
					and(
						eq(organizationMembers.organizationId, organizationId),
						eq(organizationMembers.status, "active"),
						eq(organizationMembers.kind, "human"),
						inArray(organizationMembers.userId, ids),
					),
				)),
		);
	}
	return rows;
}

/**
 * Live tedis behind member rows, keyed by the shared Descope subject. A
 * first-party tedi signs in as its own Descope user, so its membership row and
 * its tedi row carry the same subject; that link is data, never a name match.
 */
export async function listTedisByMemberDescopeUserIds(
	db: DbClient,
	organizationId: string,
	descopeUserIds: string[],
): Promise<
	Array<{ descopeUserId: string | null; tediId: string; avatar: string | null }>
> {
	const tedis = coreTable(db, d1Tedis);
	const rows: Array<{
		descopeUserId: string | null;
		tediId: string;
		avatar: string | null;
	}> = [];
	for (const ids of chunkForBoundParams([...new Set(descopeUserIds)], 50)) {
		rows.push(
			...(await db
				.select({
					descopeUserId: tedis.descopeUserId,
					tediId: tedis.id,
					avatar: tedis.avatar,
				})
				.from(tedis)
				.where(
					and(
						eq(tedis.organizationId, organizationId),
						isNull(tedis.retiredAt),
						inArray(tedis.descopeUserId, ids),
					),
				)),
		);
	}
	return rows;
}

/** Conditional tenant-scoped identity write; never grants the represented user's access. */
export async function setMemberIdentity(
	db: DbClient,
	organizationId: string,
	memberId: string,
	identity:
		| { kind: "human" }
		| {
				kind: "external_agent" | "browser_agent";
				displayName: string;
				representedUserId: string;
				/** The agent's own avatar; `undefined` leaves the stored value alone. */
				avatarUrl?: string | null;
		  },
) {
	const organizationMembers = coreTable(db, d1OrganizationMembers);
	const representedUserId =
		identity.kind !== "human" ? identity.representedUserId : null;
	return (
		await db
			.update(organizationMembers)
			.set({
				kind: identity.kind,
				representedUserId,
				...(identity.kind !== "human"
					? {
							name: identity.displayName,
							...(identity.avatarUrl !== undefined
								? { avatarUrl: identity.avatarUrl }
								: {}),
						}
					: {}),
				updatedAt: new Date().toISOString(),
			})
			.where(
				and(
					eq(organizationMembers.organizationId, organizationId),
					eq(organizationMembers.id, memberId),
					eq(organizationMembers.status, "active"),
					identity.kind === "browser_agent"
						? and(
								isNotNull(organizationMembers.userId),
								inArray(organizationMembers.role, ["member", "viewer"]),
							)
						: undefined,
					representedUserId
						? sql`EXISTS (SELECT 1 FROM organization_members AS person WHERE person.organization_id = ${organizationId} AND person.user_id = ${representedUserId} AND person.status = 'active' AND person.kind = 'human' AND person.id <> ${memberId})`
						: undefined,
				),
			)
			.returning()
	)[0];
}

/** Retain the seat as inactive so a still-valid browser JWT cannot regain access. */
export async function suspendBrowserAgentSeat(
	db: DbQueryClient,
	input: { organizationId: string; memberId: string; actorUserId: string },
) {
	const organizationMembers = coreTable(db, d1OrganizationMembers);
	const [seat] = await db
		.update(organizationMembers)
		.set({ status: "deactivated", updatedAt: new Date().toISOString() })
		.where(
			and(
				eq(organizationMembers.organizationId, input.organizationId),
				eq(organizationMembers.id, input.memberId),
				eq(organizationMembers.kind, "browser_agent"),
				inArray(organizationMembers.role, ["member", "viewer"]),
				sql`EXISTS (SELECT 1 FROM organization_members AS actor WHERE actor.organization_id = ${input.organizationId} AND actor.user_id = ${input.actorUserId} AND actor.status = 'active' AND actor.kind = 'human' AND (actor.role IN ('owner', 'admin') OR actor.user_id = ${organizationMembers.representedUserId}))`,
			),
		)
		.returning();
	return seat;
}

/**
 * Count active owners in an organization.
 *
 * Used to enforce the last-owner invariant: an org must always retain at least
 * one active owner, so a demotion/removal that would drop the count to zero is
 * rejected.
 */
export async function countActiveOwners(
	db: DbClient,
	organizationId: string,
): Promise<number> {
	const organizationMembers = coreTable(db, d1OrganizationMembers);
	return db.$count(
		organizationMembers,
		and(
			eq(organizationMembers.organizationId, organizationId),
			eq(organizationMembers.role, "owner"),
			eq(organizationMembers.status, "active"),
		),
	);
}

/** Count the active human members who can build in the organization. */
export function countActiveBuilderSeats(
	db: DbQueryClient,
	organizationId: string,
): Promise<number> {
	const members = coreTable(db, d1OrganizationMembers);
	return db.$count(
		members,
		and(
			eq(members.organizationId, organizationId),
			eq(members.status, "active"),
			eq(members.kind, "human"),
			inArray(members.role, ["owner", "admin", "member"]),
		),
	);
}

/**
 * Get all members of an organization
 *
 * @param db - Database client
 * @param organizationId - Organization ID
 * @param opts - Filter options
 */
export async function getMembersByOrganization(
	db: DbClient,
	organizationId: string,
	opts?: {
		status?: MemberStatus;
		role?: MemberRole;
		limit?: number;
		offset?: number;
	},
): Promise<OrganizationMember[]> {
	const organizationMembers = coreTable(db, d1OrganizationMembers);
	const conditions = [eq(organizationMembers.organizationId, organizationId)];

	if (opts?.status) {
		conditions.push(eq(organizationMembers.status, opts.status));
	}

	if (opts?.role) {
		conditions.push(eq(organizationMembers.role, opts.role));
	}

	return db
		.select()
		.from(organizationMembers)
		.where(and(...conditions))
		.orderBy(desc(organizationMembers.createdAt))
		.limit(opts?.limit ?? 100)
		.offset(opts?.offset ?? 0);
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

// ============================================================================
// Write Operations
// ============================================================================

/**
 * Add a member to an organization
 *
 * @param db - Database client
 * @param data - Member data
 */
export async function addMember(
	db: DbClient,
	data: Omit<NewOrganizationMember, "id" | "createdAt" | "updatedAt">,
): Promise<OrganizationMember> {
	const organizationMembers = coreTable(db, d1OrganizationMembers);
	const id = crypto.randomUUID();
	const now = new Date().toISOString();

	await db.insert(organizationMembers).values({
		...data,
		id,
		email: data.email.toLowerCase(),
		createdAt: now,
		updatedAt: now,
	});

	const created = await getMemberById(db, id);
	if (!created) {
		throw new Error(`Failed to add member: ${id}`);
	}
	return created;
}

/**
 * Invite a member to an organization
 * Creates a pending membership that becomes active when user accepts
 *
 * @param db - Database client
 * @param organizationId - Organization ID
 * @param email - Email to invite
 * @param role - Role to assign
 * @param descopeUserId - Descope user ID if already created in Descope
 * @param invitedBy - Initiating principal id (legacy callers may use a provider subject)
 */
export async function inviteMember(
	db: DbClient,
	organizationId: string,
	email: string,
	role: MemberRole = "member",
	descopeUserId?: string,
	invitedBy?: string,
): Promise<OrganizationMember> {
	const organizationMembers = coreTable(db, d1OrganizationMembers);
	const id = crypto.randomUUID();
	const now = new Date().toISOString();

	// Check if already invited/member
	const existingRows = await db
		.select()
		.from(organizationMembers)
		.where(
			and(
				eq(organizationMembers.organizationId, organizationId),
				eq(organizationMembers.email, email.toLowerCase()),
			),
		)
		.limit(1);
	const existing = existingRows[0];
	if (existing) {
		if (existing.status === "active") {
			throw new Error(`User ${email} is already a member of this organization`);
		}
		// Re-send invite for deactivated/invited users
		// Update descopeUserId if we now have it
		return updateMember(db, existing.id, {
			status: "invited",
			role,
			invitedAt: now,
			invitedBy,
			...(descopeUserId && { descopeUserId }),
		});
	}

	await db.insert(organizationMembers).values({
		id,
		organizationId,
		// `descope_user_id` is still NOT NULL and unique per organization while
		// the invitation is pending. An empty string made every pending invite
		// claim the same identity, so the second invite failed with a D1 unique
		// constraint before its email could be sent. Keep the pre-acceptance
		// placeholder unique and replace it with the verified Descope subject in
		// `acceptInvite`.
		descopeUserId: descopeUserId || `pending:${id}`,
		email: email.toLowerCase(),
		role,
		status: "invited",
		invitedAt: now,
		invitedBy,
		createdAt: now,
		updatedAt: now,
	});

	const created = await getMemberById(db, id);
	if (!created) {
		throw new Error(`Failed to invite member: ${id}`);
	}
	return created;
}

/**
 * Accept an invitation
 * Links the Descope user ID and activates membership
 *
 * @param db - Database client
 * @param memberId - Member ID
 * @param descopeUserId - Descope user ID of accepting user
 * @param userInfo - Additional user info to denormalize
 */
export async function acceptInvite(
	db: DbClient,
	memberId: string,
	descopeUserId: string,
	userInfo?: { name?: string; avatarUrl?: string },
): Promise<OrganizationMember> {
	const organizationMembers = coreTable(db, d1OrganizationMembers);
	const now = new Date().toISOString();

	await db
		.update(organizationMembers)
		.set({
			descopeUserId,
			status: "active",
			inviteAcceptedAt: now,
			lastActiveAt: now,
			...(userInfo?.name && { name: userInfo.name }),
			...(userInfo?.avatarUrl && { avatarUrl: userInfo.avatarUrl }),
			updatedAt: now,
		})
		.where(eq(organizationMembers.id, memberId));

	const updated = await getMemberById(db, memberId);
	if (!updated) {
		throw new Error(`Member not found: ${memberId}`);
	}
	return updated;
}

/**
 * Update a member
 *
 * @param db - Database client
 * @param id - Member ID
 * @param data - Fields to update
 */
export async function updateMember(
	db: DbClient,
	id: string,
	data: Partial<Omit<NewOrganizationMember, "id" | "createdAt">>,
): Promise<OrganizationMember> {
	const organizationMembers = coreTable(db, d1OrganizationMembers);
	const now = new Date().toISOString();

	await db
		.update(organizationMembers)
		.set({
			...data,
			...(data.email && { email: data.email.toLowerCase() }),
			updatedAt: now,
		})
		.where(eq(organizationMembers.id, id));

	const updated = await getMemberById(db, id);
	if (!updated) {
		throw new Error(`Member not found: ${id}`);
	}
	return updated;
}

/**
 * Update member role, refusing to demote the last active owner.
 * Returns undefined when the guarded UPDATE changes no row.
 *
 * @param db - Database client
 * @param organizationId - Organization ID
 * @param id - Member ID
 * @param role - New role
 */
export async function updateMemberRole(
	db: DbQueryClient,
	organizationId: string,
	id: string,
	role: MemberRole,
): Promise<OrganizationMember | undefined> {
	const organizationMembers = coreTable(db, d1OrganizationMembers);
	const activeOwners = db
		.select({ count: sql<number>`count(*)` })
		.from(organizationMembers)
		.where(
			and(
				eq(organizationMembers.organizationId, organizationId),
				eq(organizationMembers.role, "owner"),
				eq(organizationMembers.status, "active"),
			),
		);

	const [updated] = await db
		.update(organizationMembers)
		.set({ role, updatedAt: new Date().toISOString() })
		.where(
			and(
				eq(organizationMembers.id, id),
				eq(organizationMembers.organizationId, organizationId),
				role === "owner"
					? undefined
					: sql`(${organizationMembers.role} <> 'owner' OR (${activeOwners}) > 1)`,
			),
		)
		.returning();
	return updated;
}

/**
 * Replace a member's additive permission overrides.
 *
 * Stores the canonical vocabulary (`OrganizationPermission[]`), which is what
 * the column has always been typed as. Persistence does not police the values:
 * the API bounds them to `TENANT_GRANTABLE_PERMISSIONS` on write AND filters
 * them again on read, so a row written by any other path cannot become
 * authority.
 *
 * @param db - Database client
 * @param id - Member ID
 * @param permissions - Complete desired override list; empty clears them
 */
export async function setMemberPermissions(
	db: DbClient,
	id: string,
	permissions: OrganizationPermission[],
): Promise<OrganizationMember> {
	return updateMember(db, id, {
		customPermissions: permissions.length > 0 ? permissions : null,
	});
}

/**
 * Remove a member (hard delete)
 * Use deactivateMember for soft-delete
 *
 * @param db - Database client
 * @param id - Member ID
 */
export async function removeMember(db: DbClient, id: string): Promise<void> {
	const organizationMembers = coreTable(db, d1OrganizationMembers);
	await db.delete(organizationMembers).where(eq(organizationMembers.id, id));
}
