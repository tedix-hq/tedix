import { auditWriteTable } from "../audit-delivery/tables";
import { jsonRead, dateTime, coreStore } from "../../core-store/dialect";
import { coreTable } from "../../core-store/client";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { and, eq, exists, inArray, ne, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import {
	type ExternalAgentPrincipal,
	externalAgentPrincipals as d1ExternalAgentPrincipals,
	externalAgentSessions as d1ExternalAgentSessions,
} from "../../schema/external-agent-identity";
import { ExternalAgentIdentityError } from "./errors";

/** An owner or admin marks a disposable principal with `verificationFixture: true`. */
function verificationFixture(
	db: DbClient,
	principals: typeof d1ExternalAgentPrincipals,
) {
	return coreStore(db) === "postgres"
		? sql`${jsonRead(db, principals.metadata, ["verificationFixture"], "json")} = 'true'::jsonb`
		: sql`${jsonRead(db, principals.metadata, ["verificationFixture"])} = 1`;
}

/** The organization's verification fixtures, which agents may suspend and reactivate. */
export async function listExternalAgentVerificationFixtures(
	db: DbClient,
	params: { organizationId: string },
): Promise<ExternalAgentPrincipal[]> {
	const externalAgentPrincipals = coreTable(db, d1ExternalAgentPrincipals);
	return db
		.select()
		.from(externalAgentPrincipals)
		.where(
			and(
				eq(externalAgentPrincipals.organizationId, params.organizationId),
				verificationFixture(db, externalAgentPrincipals),
			),
		)
		.orderBy(externalAgentPrincipals.key)
		.limit(20);
}

/**
 * Suspend or reactivate a verification fixture for a verified agent session,
 * with an audit row in the same batch. Any other principal, a retired fixture
 * or the acting agent itself is reported as not found and left unchanged.
 */
export async function setExternalAgentVerificationFixtureStatus(
	db: DbClient,
	params: {
		organizationId: string;
		principalId: string;
		actorPrincipalId: string;
		actorSessionId: string | null;
		status: "active" | "suspended";
		updatedAt: string;
	},
): Promise<ExternalAgentPrincipal> {
	const auditEvents = auditWriteTable(db);
	const externalAgentPrincipals = coreTable(db, d1ExternalAgentPrincipals);
	const externalAgentSessions = coreTable(db, d1ExternalAgentSessions);
	const target = and(
		eq(externalAgentPrincipals.organizationId, params.organizationId),
		eq(externalAgentPrincipals.id, params.principalId),
		ne(externalAgentPrincipals.id, params.actorPrincipalId),
		inArray(externalAgentPrincipals.status, ["active", "suspended"]),
		verificationFixture(db, externalAgentPrincipals),
	);
	const postgres = coreStore(db) === "postgres";
	const seconds = Math.floor(Date.parse(params.updatedAt) / 1000);
	const audit = db.insert(auditEvents).select(
		db
			.select({
				id: sql<string>`${crypto.randomUUID()}`.as("audit_id"),
				organizationId: sql<string>`${params.organizationId}`.as("audit_org"),
				actorId: sql<string>`${params.actorPrincipalId}`.as("audit_actor"),
				actorType: sql<string>`'external_agent'`.as("audit_actor_type"),
				action:
					sql<string>`'external_agent.verification_fixture.status_changed'`.as(
						"audit_action",
					),
				resourceType: sql<string>`'external_agent_principal'`.as(
					"audit_resource_type",
				),
				resourceId: externalAgentPrincipals.id,
				metadata: sql<Record<string, JsonValue>>`${
					postgres
						? sql`jsonb_build_object('from', ${externalAgentPrincipals.status}, 'to', ${params.status}::text, 'sessionId', ${params.actorSessionId}::text)`
						: sql`json_object('from', ${externalAgentPrincipals.status}, 'to', ${params.status}, 'sessionId', ${params.actorSessionId})`
				}`.as("audit_metadata"),
				ipAddress: sql<string | null>`NULL`.as("audit_ip"),
				userAgent: sql<string | null>`NULL`.as("audit_user_agent"),
				timestamp:
					sql<Date>`${postgres ? dateTime(db, sql`${seconds}`) : sql`${seconds}`}`.as(
						"audit_timestamp",
					),
			})
			.from(externalAgentPrincipals)
			.where(target),
	);
	const update = db
		.update(externalAgentPrincipals)
		.set({ status: params.status, updatedAt: params.updatedAt })
		.where(target)
		.returning();
	// Suspending ends the fixture's open sessions, as for any other principal.
	const endSessions = db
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
				exists(
					db
						.select({ id: externalAgentPrincipals.id })
						.from(externalAgentPrincipals)
						.where(
							and(
								eq(
									externalAgentPrincipals.organizationId,
									params.organizationId,
								),
								eq(externalAgentPrincipals.id, params.principalId),
								ne(externalAgentPrincipals.id, params.actorPrincipalId),
								eq(externalAgentPrincipals.status, "suspended"),
								verificationFixture(db, externalAgentPrincipals),
							),
						),
				),
			),
		);
	const [, rows] =
		params.status === "suspended"
			? await db.batch([audit, update, endSessions])
			: await db.batch([audit, update]);
	if (!rows[0])
		throw new ExternalAgentIdentityError(
			"principal_not_found",
			"Verification fixture not found",
		);
	return rows[0];
}
