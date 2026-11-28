import {
	identityRoutingCacheConfigured,
	readIdentityRoutingValue,
} from "../identity-routing-cache";
import { PrincipalIdentityConflictError as IdentityConflictError } from "../utils/principal-identities";

export const PrincipalIdentityConflictError = IdentityConflictError;
export type PrincipalIdentityConflictError = IdentityConflictError;
import { and, eq, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { coreTable } from "../core-store/client";
import { jsonRead } from "../core-store/dialect";
import type { OrganizationPermission } from "@tedix/api-contract/schemas/user-settings";
import type { DbQueryClient } from "../query-client";
import { organizationMembers as schemaOrganizationMembers } from "../schema/organization-members";
import { organizations as schemaOrganizations } from "../schema/organizations";
import type {
	NewPrincipalIdentity,
	PrincipalIdentity,
	PrincipalType,
} from "../schema/principal-identities";
import { principalIdentities as schemaPrincipalIdentities } from "../schema/principal-identities";
import { projects as schemaProjects, type Project } from "../schema/projects";

export interface ExternalIdentity {
	provider: string;
	issuer: string;
	subject: string;
}

export interface CanonicalPrincipal {
	organizationId?: string | null;
	principalType: PrincipalType;
	principalId: string;
}

function trimTrailingSlashes(value: string): string {
	let end = value.length;
	while (end > 0 && value[end - 1] === "/") end -= 1;
	return value.slice(0, end);
}

function normalizeExternalIdentity(
	identity: ExternalIdentity,
): ExternalIdentity {
	const provider = identity.provider.trim().toLowerCase();
	const issuer = trimTrailingSlashes(identity.issuer.trim());
	const subject = identity.subject.trim();
	if (!provider || !issuer || !subject) {
		throw new Error(
			"External identity provider, issuer, and subject are required",
		);
	}
	return { provider, issuer, subject };
}

export interface UserTenantIdentityContext {
	organizationId: string;
	canonicalUserId: string | null;
	/** Null means no membership row; false means an explicitly inactive row. */
	memberIsActive: boolean | null;
	memberId: string | null;
	memberUserId: string | null;
	memberDescopeUserId: string | null;
	memberKind: typeof schemaOrganizationMembers.$inferSelect.kind | null;
	memberRole: string | null;
	memberPermissionOverrides: OrganizationPermission[] | null;
	reviewProject?: { id: string; project: Project | undefined };
}

/**
 * Resolve the canonical organization, user, and tenant membership required by
 * user-JWT authentication in one D1 statement. Canonical identity mappings win;
 * the Descope compatibility columns remain a read-only fallback for rows that
 * have not yet passed through the provider-neutral bootstrap.
 */
export async function resolveUserTenantIdentityContext(
	db: DbQueryClient,
	input: {
		organizationIdentity: ExternalIdentity;
		userIdentity: ExternalIdentity;
		reviewProjectId?: string;
	},
): Promise<UserTenantIdentityContext | undefined> {
	if (!identityRoutingCacheConfigured(db))
		return loadUserTenantIdentityContext(db, input);
	const { reviewProjectId, ...identityInput } = input;
	const identity = await readIdentityRoutingValue(
		db,
		["user-tenant", identityInput],
		() => loadUserTenantIdentityContext(db, identityInput),
	);
	if (!identity || !reviewProjectId) return identity;
	const projects = coreTable(db, schemaProjects);
	const [project] = await db
		.select()
		.from(projects)
		.where(eq(projects.id, reviewProjectId));
	return { ...identity, reviewProject: { id: reviewProjectId, project } };
}

async function loadUserTenantIdentityContext(
	db: DbQueryClient,
	input: Parameters<typeof resolveUserTenantIdentityContext>[1],
): Promise<UserTenantIdentityContext | undefined> {
	const organizationIdentity = normalizeExternalIdentity(
		input.organizationIdentity,
	);
	const userIdentity = normalizeExternalIdentity(input.userIdentity);
	const principalIdentities = coreTable(db, schemaPrincipalIdentities);
	const organizations = coreTable(db, schemaOrganizations);
	const organizationMembers = coreTable(db, schemaOrganizationMembers);
	const projects = coreTable(db, schemaProjects);
	const organizationMapping = alias(
		principalIdentities,
		"tenant_organization_identity",
	);
	const userMapping = alias(principalIdentities, "tenant_user_identity");
	// Resolve at most two candidates by indexed identity/tenant lookups before
	// joining membership. An OR across the outer join scans every organization.
	const candidateOrganizations = db
		.select({ id: principalIdentities.principalId })
		.from(principalIdentities)
		.where(
			and(
				eq(principalIdentities.provider, organizationIdentity.provider),
				eq(principalIdentities.issuer, organizationIdentity.issuer),
				eq(principalIdentities.subject, organizationIdentity.subject),
				eq(principalIdentities.principalType, "organization"),
				eq(principalIdentities.status, "active"),
			),
		)
		.union(
			db
				.select({ id: organizations.id })
				.from(organizations)
				.where(eq(organizations.descopeTenantId, organizationIdentity.subject)),
		);

	const identityStatement = db
		.select({
			organizationId: sql<string>`${organizations.id}`.as(
				"identity_context_organization_id",
			),
			canonicalUserId: sql<string | null>`${userMapping.principalId}`.as(
				"identity_context_user_id",
			),
			memberId: sql<string | null>`${organizationMembers.id}`.as(
				"identity_context_member_id",
			),
			memberUserId: sql<string | null>`${organizationMembers.userId}`.as(
				"identity_context_member_user_id",
			),
			memberDescopeUserId: sql<
				string | null
			>`${organizationMembers.descopeUserId}`.as(
				"identity_context_member_descope_user_id",
			),
			memberIsActive: sql<boolean | null>`CASE
				WHEN ${organizationMembers.id} IS NULL THEN NULL
				WHEN ${organizationMembers.status} = 'active' THEN 1
				ELSE 0 END`
				.mapWith(Boolean)
				.as("identity_context_member_is_active"),
			memberRole: sql<string | null>`${organizationMembers.role}`.as(
				"identity_context_member_role",
			),
			memberKind: sql<
				typeof organizationMembers.$inferSelect.kind | null
			>`${organizationMembers.kind}`.as("identity_context_member_kind"),
			memberPermissionOverrides: sql<
				OrganizationPermission[] | null
			>`${organizationMembers.customPermissions}`
				.mapWith(organizationMembers.customPermissions)
				.as("identity_context_member_permissions"),
		})
		.from(organizations)
		.leftJoin(
			organizationMapping,
			and(
				eq(organizationMapping.provider, organizationIdentity.provider),
				eq(organizationMapping.issuer, organizationIdentity.issuer),
				eq(organizationMapping.subject, organizationIdentity.subject),
				eq(organizationMapping.principalType, "organization"),
				eq(organizationMapping.status, "active"),
				eq(organizationMapping.principalId, organizations.id),
			),
		)
		.leftJoin(
			userMapping,
			and(
				eq(userMapping.provider, userIdentity.provider),
				eq(userMapping.issuer, userIdentity.issuer),
				eq(userMapping.subject, userIdentity.subject),
				eq(userMapping.principalType, "user"),
				eq(userMapping.status, "active"),
			),
		)
		.leftJoin(
			organizationMembers,
			and(
				eq(organizationMembers.organizationId, organizations.id),
				or(
					and(
						isNotNull(userMapping.principalId),
						eq(organizationMembers.userId, userMapping.principalId),
					),
					eq(organizationMembers.descopeUserId, userIdentity.subject),
				),
			),
		)
		.where(
			and(
				// bound-params: SQL subquery with six fixed bindings, not a caller-supplied list.
				inArray(organizations.id, candidateOrganizations),
				sql`${jsonRead(db, organizations.metadata, ["retiredAt"])} IS NULL`,
			),
		)
		.orderBy(
			sql`CASE WHEN ${organizationMapping.id} IS NOT NULL THEN 0 ELSE 1 END`,
			sql`CASE WHEN ${organizationMembers.userId} = ${userMapping.principalId} THEN 0 ELSE 1 END`,
		)
		.limit(1);

	// The review policy and identity are independent reads. Keep both live,
	// but send them to D1 together instead of paying another round trip.
	const [identityRows, projectRows] = input.reviewProjectId
		? await db.batch([
				identityStatement,
				db
					.select()
					.from(projects)
					.where(eq(projects.id, input.reviewProjectId)),
			])
		: [await identityStatement, undefined];
	const row = identityRows[0];
	if (!row) return undefined;
	return {
		...row,
		...(input.reviewProjectId
			? {
					reviewProject: {
						id: input.reviewProjectId,
						project: projectRows?.[0],
					},
				}
			: {}),
		memberRole: row.memberIsActive ? row.memberRole : null,
		memberPermissionOverrides: row.memberIsActive
			? row.memberPermissionOverrides
			: null,
	};
}

export async function resolvePrincipalIdentity(
	db: DbQueryClient,
	identity: ExternalIdentity,
	options?: {
		principalType?: PrincipalType;
		organizationId?: string | null;
		includeRevoked?: boolean;
	},
): Promise<PrincipalIdentity | undefined> {
	return readIdentityRoutingValue(
		db,
		[
			"principal-identity",
			identity,
			options?.principalType,
			options?.includeRevoked ?? false,
			options && "organizationId" in options
				? [options.organizationId ?? null]
				: [],
		],
		async () => {
			const principalIdentities = coreTable(db, schemaPrincipalIdentities);
			const external = normalizeExternalIdentity(identity);
			const conditions = [
				eq(principalIdentities.provider, external.provider),
				eq(principalIdentities.issuer, external.issuer),
				eq(principalIdentities.subject, external.subject),
			];
			if (!options?.includeRevoked) {
				conditions.push(eq(principalIdentities.status, "active"));
			}
			if (options?.principalType) {
				conditions.push(
					eq(principalIdentities.principalType, options.principalType),
				);
			}
			if (options && "organizationId" in options) {
				conditions.push(
					options.organizationId === null ||
						options.organizationId === undefined
						? isNull(principalIdentities.organizationId)
						: eq(principalIdentities.organizationId, options.organizationId),
				);
			}
			const [row] = await db
				.select()
				.from(principalIdentities)
				.where(and(...conditions))
				.limit(1);
			return row;
		},
	);
}

export async function bindPrincipalIdentity(
	db: DbQueryClient,
	input: CanonicalPrincipal &
		ExternalIdentity & {
			id?: string;
			metadata?: NewPrincipalIdentity["metadata"];
			verifiedAt?: string;
		},
): Promise<PrincipalIdentity> {
	const principalIdentities = coreTable(db, schemaPrincipalIdentities);
	const external = normalizeExternalIdentity(input);
	const existing = await resolvePrincipalIdentity(db, external, {
		includeRevoked: true,
	});
	if (existing) {
		if (
			existing.principalType !== input.principalType ||
			existing.principalId !== input.principalId ||
			(existing.organizationId ?? null) !== (input.organizationId ?? null)
		) {
			throw new PrincipalIdentityConflictError(
				`External identity is already bound to ${existing.principalType}:${existing.principalId}`,
			);
		}
		const now = input.verifiedAt ?? new Date().toISOString();
		const [updated] = await db
			.update(principalIdentities)
			.set({
				status: "active",
				lastVerifiedAt: now,
				updatedAt: now,
				...(input.metadata ? { metadata: input.metadata } : {}),
			})
			.where(eq(principalIdentities.id, existing.id))
			.returning();
		if (!updated)
			throw new Error("Failed to refresh principal identity mapping");
		return updated;
	}

	const now = input.verifiedAt ?? new Date().toISOString();
	await db
		.insert(principalIdentities)
		.values({
			id: input.id ?? crypto.randomUUID(),
			organizationId: input.organizationId ?? null,
			principalType: input.principalType,
			principalId: input.principalId,
			provider: external.provider,
			issuer: external.issuer,
			subject: external.subject,
			status: "active",
			metadata: input.metadata ?? {},
			lastVerifiedAt: now,
			createdAt: now,
			updatedAt: now,
		})
		.onConflictDoNothing();

	const bound = await resolvePrincipalIdentity(db, external, {
		includeRevoked: true,
	});
	if (!bound) throw new Error("Failed to bind principal identity mapping");
	if (
		bound.principalType !== input.principalType ||
		bound.principalId !== input.principalId ||
		(bound.organizationId ?? null) !== (input.organizationId ?? null)
	) {
		throw new PrincipalIdentityConflictError(
			`External identity was concurrently bound to ${bound.principalType}:${bound.principalId}`,
		);
	}
	return bound;
}

export async function listPrincipalIdentities(
	db: DbQueryClient,
	principal: CanonicalPrincipal,
): Promise<PrincipalIdentity[]> {
	const principalIdentities = coreTable(db, schemaPrincipalIdentities);
	const conditions = [
		eq(principalIdentities.principalType, principal.principalType),
		eq(principalIdentities.principalId, principal.principalId),
	];
	if (principal.organizationId !== undefined) {
		conditions.push(
			principal.organizationId === null
				? isNull(principalIdentities.organizationId)
				: eq(principalIdentities.organizationId, principal.organizationId),
		);
	}
	return db
		.select()
		.from(principalIdentities)
		.where(and(...conditions));
}

export async function revokePrincipalIdentity(
	db: DbQueryClient,
	identity: ExternalIdentity,
	revokedAt = new Date().toISOString(),
): Promise<boolean> {
	const principalIdentities = coreTable(db, schemaPrincipalIdentities);
	const external = normalizeExternalIdentity(identity);
	const result = await db
		.update(principalIdentities)
		.set({ status: "revoked", updatedAt: revokedAt })
		.where(
			and(
				eq(principalIdentities.provider, external.provider),
				eq(principalIdentities.issuer, external.issuer),
				eq(principalIdentities.subject, external.subject),
				eq(principalIdentities.status, "active"),
			),
		)
		.returning({ id: principalIdentities.id });
	return result.length > 0;
}
