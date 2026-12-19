import { auditWriteTable } from "../audit-delivery/tables";
import {
	jsonWrite,
	jsonParameter,
	jsonRead,
	dateTime,
	coreStore,
} from "../../core-store/dialect";
import { coreTable } from "../../core-store/client";

import * as z from "zod";
import { ExternalAgentWorkManagementGrantSchema } from "@tedix/api-contract/schemas/external-agent-identity";
import { organizationMembers as d1OrganizationMembers } from "../../schema/organization-members";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { and, eq, exists, gt, inArray, isNull, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import type { DbClient } from "../../client";
import { apiKeys as d1ApiKeys } from "../../schema/api-keys";
import {
	type ExternalAgentPrincipal,
	externalAgentBindingCleanup as d1ExternalAgentBindingCleanup,
	externalAgentPrincipals as d1ExternalAgentPrincipals,
	externalAgentSessions as d1ExternalAgentSessions,
	externalAgentMcpCredentials as d1ExternalAgentMcpCredentials,
	externalAgentMcpIssuanceLeases as d1ExternalAgentMcpIssuanceLeases,
} from "../../schema/external-agent-identity";
import { ExternalAgentIdentityError } from "./errors";
import { getExternalAgentPrincipal } from "./principal-reads";

/**
 * Point an active aih_m2m principal at a freshly minted binding client.
 * Re-enrollment rotates the once-only credential: the caller supplies the
 * binding it observed so a concurrent rotation loses instead of winning twice.
 */
export async function rebindExternalAgentM2mCredential(
	db: DbClient,
	params: {
		organizationId: string;
		principalId: string;
		credentialBindingId: string;
		expectedCredentialBindingId: string;
		expectedCredentialBindingType?: "api_key" | "aih_m2m";
		supersededMcpServerId?: string;
		metadata: Record<string, JsonValue>;
		updatedAt: string;
	},
): Promise<ExternalAgentPrincipal | null> {
	const externalAgentPrincipals = coreTable(db, d1ExternalAgentPrincipals);
	const apiKeys = coreTable(db, d1ApiKeys);
	const activeLegacyKey =
		params.expectedCredentialBindingType === "api_key"
			? exists(
					db
						.select({ id: apiKeys.id })
						.from(apiKeys)
						.where(
							and(
								eq(apiKeys.id, params.expectedCredentialBindingId),
								eq(apiKeys.organizationId, params.organizationId),
								eq(apiKeys.status, "active"),
								or(
									isNull(apiKeys.expiresAt),
									gt(apiKeys.expiresAt, params.updatedAt),
								),
							),
						),
				)
			: undefined;
	const scoped = and(
		eq(externalAgentPrincipals.organizationId, params.organizationId),
		eq(externalAgentPrincipals.id, params.principalId),
	);
	const rebind = db
		.update(externalAgentPrincipals)
		.set({
			credentialBindingType: "aih_m2m",
			credentialBindingId: params.credentialBindingId,
			metadata: params.metadata,
			updatedAt: params.updatedAt,
		})
		.where(
			and(
				scoped,
				eq(
					externalAgentPrincipals.credentialBindingType,
					params.expectedCredentialBindingType ?? "aih_m2m",
				),
				eq(externalAgentPrincipals.status, "active"),
				activeLegacyKey,
				eq(
					externalAgentPrincipals.credentialBindingId,
					params.expectedCredentialBindingId,
				),
			),
		)
		.returning();

	if (!params.supersededMcpServerId) return (await rebind)[0] ?? null;

	const bindingCleanup = coreTable(db, d1ExternalAgentBindingCleanup);
	// Only the winning rotation can enqueue cleanup: the freshly minted
	// client must be the principal's binding after the compare-and-swap.
	const [rows] = await db.batch([
		rebind,
		db
			.insert(bindingCleanup)
			.select(
				db
					.select({
						clientRecordId:
							sql<string>`${params.expectedCredentialBindingId}`.as(
								"client_record_id",
							),
						organizationId: externalAgentPrincipals.organizationId,
						principalId: sql<string>`${externalAgentPrincipals.id}`.as(
							"principal_id",
						),
						mcpServerId: sql<string>`${params.supersededMcpServerId}`.as(
							"mcp_server_id",
						),
						queuedAt: sql<string>`${params.updatedAt}`.as("queued_at"),
					})
					.from(externalAgentPrincipals)
					.where(
						and(
							scoped,
							eq(externalAgentPrincipals.credentialBindingType, "aih_m2m"),
							eq(
								externalAgentPrincipals.credentialBindingId,
								params.credentialBindingId,
							),
						),
					),
			)
			.onConflictDoNothing({ target: bindingCleanup.clientRecordId }),
	]);
	return rows[0] ?? null;
}

export async function createExternalAgentPrincipal(
	db: DbClient,
	input: {
		id: string;
		organizationId: string;
		key: string;
		displayName: string;
		credentialBindingType:
			| "api_key"
			| "github_actions_oidc"
			| "owner_user"
			| "aih_m2m";
		credentialBindingId: string;
		createdByType: "user" | "api_key" | "platform";
		createdById: string;
		metadata?: Record<string, JsonValue>;
		createdAt: string;
	},
): Promise<ExternalAgentPrincipal> {
	const organizationMembers = coreTable(db, d1OrganizationMembers);
	const externalAgentPrincipals = coreTable(db, d1ExternalAgentPrincipals);
	const representedUserId = input.metadata?.representedUserId;
	if (representedUserId !== undefined) {
		if (typeof representedUserId !== "string" || !representedUserId.trim())
			throw new ExternalAgentIdentityError(
				"binding_conflict",
				"Representation requires a canonical human user id",
			);
		const representedPerson = alias(organizationMembers, "represented_person");
		const inserted = await db
			.insert(externalAgentPrincipals)
			.select(
				db
					.select({
						id: sql<string>`${input.id}`.as("id"),
						organizationId: sql<string>`${input.organizationId}`.as(
							"organization_id",
						),
						key: sql<string>`${input.key}`.as("key"),
						displayName: sql<string>`${input.displayName}`.as("display_name"),
						status: sql<"active">`'active'`.as("status"),
						credentialBindingType: sql<
							typeof input.credentialBindingType
						>`${input.credentialBindingType}`.as("credential_binding_type"),
						credentialBindingId: sql<string>`${input.credentialBindingId}`.as(
							"credential_binding_id",
						),
						createdByType: sql<
							typeof input.createdByType
						>`${input.createdByType}`.as("created_by_type"),
						createdById: sql<string>`${input.createdById}`.as("created_by_id"),
						metadata: sql<
							Record<string, JsonValue>
						>`${jsonParameter(db, input.metadata)}`.as("metadata"),
						createdAt: sql<string>`${input.createdAt}`.as("created_at"),
						updatedAt: sql<string>`${input.createdAt}`.as("updated_at"),
					})
					.from(representedPerson)
					.where(
						and(
							eq(representedPerson.organizationId, input.organizationId),
							eq(representedPerson.userId, representedUserId),
							eq(representedPerson.status, "active"),
							eq(representedPerson.kind, "human"),
							inArray(representedPerson.role, ["owner", "admin", "member"]),
						),
					)
					.limit(1),
			)
			.onConflictDoNothing()
			.returning({ id: externalAgentPrincipals.id });
		if (inserted.length)
			return (await getExternalAgentPrincipal(db, {
				organizationId: input.organizationId,
				principalId: input.id,
			}))!;
	} else {
		const inserted = await db
			.insert(externalAgentPrincipals)
			.values({
				...input,
				status: "active",
				metadata: input.metadata ?? {},
				updatedAt: input.createdAt,
			})
			.onConflictDoNothing()
			.returning();
		if (inserted[0]) return inserted[0];
	}

	const byKey = await db
		.select()
		.from(externalAgentPrincipals)
		.where(
			and(
				eq(externalAgentPrincipals.organizationId, input.organizationId),
				eq(externalAgentPrincipals.key, input.key),
			),
		)
		.limit(1);
	const existing = byKey[0];
	if (
		existing &&
		existing.credentialBindingType === input.credentialBindingType &&
		existing.credentialBindingId === input.credentialBindingId
	) {
		return existing;
	}
	throw new ExternalAgentIdentityError(
		"binding_conflict",
		representedUserId === undefined
			? "External-agent key or credential binding is already owned by another principal"
			: "Representation requires an active human non-viewer member in this organization and an unused principal binding",
	);
}

export async function setExternalAgentPrincipalStatus(
	db: DbClient,
	params: {
		organizationId: string;
		principalId: string;
		status: "active" | "suspended" | "retired";
		updatedAt: string;
	},
): Promise<ExternalAgentPrincipal> {
	const externalAgentPrincipals = coreTable(db, d1ExternalAgentPrincipals);
	const externalAgentSessions = coreTable(db, d1ExternalAgentSessions);
	const principalUpdate = db
		.update(externalAgentPrincipals)
		.set({ status: params.status, updatedAt: params.updatedAt })
		.where(
			and(
				eq(externalAgentPrincipals.organizationId, params.organizationId),
				eq(externalAgentPrincipals.id, params.principalId),
			),
		)
		.returning();
	const [rows] =
		params.status === "active"
			? [await principalUpdate]
			: await db.batch([
					principalUpdate,
					db
						.update(externalAgentSessions)
						.set({
							status: "ended",
							lastSeenAt: params.updatedAt,
							endedAt: params.updatedAt,
						})
						.where(
							and(
								eq(externalAgentSessions.organizationId, params.organizationId),
								eq(externalAgentSessions.principalId, params.principalId),
								eq(externalAgentSessions.status, "active"),
							),
						),
				]);
	if (!rows[0]) {
		throw new ExternalAgentIdentityError(
			"principal_not_found",
			"External-agent principal not found",
		);
	}
	return rows[0];
}

/** Atomic grant replacement and audit; JSON operations preserve unrelated metadata. */
export async function setExternalAgentWorkManagement(
	db: DbClient,
	params: {
		organizationId: string;
		principalId: string;
		actorId: string;
		grant: z.infer<typeof ExternalAgentWorkManagementGrantSchema> | null;
		updatedAt: string;
	},
): Promise<ExternalAgentPrincipal> {
	const auditEvents = auditWriteTable(db);
	const externalAgentPrincipals = coreTable(db, d1ExternalAgentPrincipals);
	const predicate = and(
		eq(externalAgentPrincipals.organizationId, params.organizationId),
		eq(externalAgentPrincipals.id, params.principalId),
	);
	const grant =
		params.grant === null
			? null
			: ExternalAgentWorkManagementGrantSchema.parse(params.grant);
	const audit = db.insert(auditEvents).select(
		db
			.select({
				id: sql<string>`${crypto.randomUUID()}`.as("audit_id"),
				organizationId: sql<string>`${params.organizationId}`.as("audit_org"),
				actorId: sql<string>`${params.actorId}`.as("audit_actor"),
				actorType: sql<string>`'user'`.as("audit_actor_type"),
				action: sql<string>`'external_agent.work_management.updated'`.as(
					"audit_action",
				),
				resourceType: sql<string>`'external_agent_principal'`.as(
					"audit_resource_type",
				),
				resourceId: externalAgentPrincipals.id,
				metadata: sql<
					Record<string, JsonValue>
				>`${coreStore(db) === "postgres" ? sql`jsonb_build_object('previousGrant', ${jsonRead(db, externalAgentPrincipals.metadata, ["workManagement"], "json")}, 'grant', ${jsonParameter(db, grant)})` : sql`json_object('previousGrant', ${jsonRead(db, externalAgentPrincipals.metadata, ["workManagement"])}, 'grant', json(${JSON.stringify(grant)}))`}`.as(
					"audit_metadata",
				),
				ipAddress: sql<string | null>`NULL`.as("audit_ip"),
				userAgent: sql<string | null>`NULL`.as("audit_user_agent"),
				timestamp:
					sql<Date>`${coreStore(db) === "postgres" ? dateTime(db, sql`${Math.floor(Date.parse(params.updatedAt) / 1000)}`) : sql`${Math.floor(Date.parse(params.updatedAt) / 1000)}`}`.as(
						"audit_timestamp",
					),
			})
			.from(externalAgentPrincipals)
			.where(predicate),
	);
	const update = db
		.update(externalAgentPrincipals)
		.set({
			metadata:
				grant === null
					? coreStore(db) === "postgres"
						? sql`${externalAgentPrincipals.metadata} - 'workManagement'`
						: sql`json_remove(${externalAgentPrincipals.metadata}, '$.workManagement')`
					: jsonWrite(
							db,
							externalAgentPrincipals.metadata,
							["workManagement"],
							grant,
						),
			updatedAt: params.updatedAt,
		})
		.where(predicate)
		.returning();
	const [, rows] = await db.batch([audit, update]);
	if (!rows[0])
		throw new ExternalAgentIdentityError(
			"principal_not_found",
			"External-agent principal not found",
		);
	return rows[0];
}

/** Display name only: the key is immutable because provenance refers to it. */
export async function renameExternalAgentPrincipal(
	db: DbClient,
	params: {
		organizationId: string;
		principalId: string;
		displayName: string;
		updatedAt: string;
	},
): Promise<ExternalAgentPrincipal> {
	const externalAgentPrincipals = coreTable(db, d1ExternalAgentPrincipals);
	const [row] = await db
		.update(externalAgentPrincipals)
		.set({ displayName: params.displayName, updatedAt: params.updatedAt })
		.where(
			and(
				eq(externalAgentPrincipals.organizationId, params.organizationId),
				eq(externalAgentPrincipals.id, params.principalId),
			),
		)
		.returning();
	if (!row) {
		throw new ExternalAgentIdentityError(
			"principal_not_found",
			"External-agent principal not found",
		);
	}
	return row;
}

/** Local denial is atomic; remote deletion runs only after this batch commits. */
export async function disableExternalAgentPrincipal(
	db: DbClient,
	params: {
		organizationId: string;
		principalId: string;
		reason: string;
		now: string;
	},
): Promise<ExternalAgentPrincipal> {
	const apiKeys = coreTable(db, d1ApiKeys);
	const externalAgentPrincipals = coreTable(db, d1ExternalAgentPrincipals);
	const externalAgentMcpCredentials = coreTable(
		db,
		d1ExternalAgentMcpCredentials,
	);
	const externalAgentMcpIssuanceLeases = coreTable(
		db,
		d1ExternalAgentMcpIssuanceLeases,
	);
	const scoped = and(
		eq(externalAgentPrincipals.organizationId, params.organizationId),
		eq(externalAgentPrincipals.id, params.principalId),
	);
	const [principals] = await db.batch([
		db
			.update(externalAgentPrincipals)
			.set({
				status: "suspended",
				updatedAt: params.now,
				metadata: jsonWrite(
					db,
					jsonWrite(
						db,
						externalAgentPrincipals.metadata,
						["providerCleanup"],
						"pending",
					),
					["disableReason"],
					params.reason,
				),
			})
			.where(scoped)
			.returning(),
		db
			.update(externalAgentMcpCredentials)
			.set({ status: "revoked", revokedAt: params.now })
			.where(
				and(
					eq(externalAgentMcpCredentials.organizationId, params.organizationId),
					eq(externalAgentMcpCredentials.principalId, params.principalId),
					eq(externalAgentMcpCredentials.status, "active"),
				),
			),
		db
			.update(apiKeys)
			.set({
				status: "revoked",
				revokedAt: params.now,
				revokeReason: params.reason,
				updatedAt: params.now,
				previousKeyHash: null,
				previousKeyExpiresAt: null,
			})
			.where(
				and(
					eq(apiKeys.organizationId, params.organizationId),
					sql`${apiKeys.id} IN (SELECT credential_binding_id FROM ${externalAgentPrincipals} WHERE organization_id = ${params.organizationId} AND id = ${params.principalId} AND credential_binding_type = 'api_key')`,
				),
			),
		db
			.delete(externalAgentMcpIssuanceLeases)
			.where(
				and(
					eq(
						externalAgentMcpIssuanceLeases.organizationId,
						params.organizationId,
					),
					eq(externalAgentMcpIssuanceLeases.principalId, params.principalId),
				),
			),
	]);
	if (!principals[0])
		throw new ExternalAgentIdentityError(
			"principal_not_found",
			"External-agent principal not found",
		);
	return principals[0];
}
