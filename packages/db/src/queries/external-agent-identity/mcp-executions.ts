import {
	externalAgentAttributions,
	externalAgentMcpCredentials,
	externalAgentSessions,
} from "../../schema-pg/tables/external-agents";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { and, eq, gte, isNull, lte, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { DbClient } from "../../client";
import { type ExternalAgentAttribution } from "../../schema/external-agent-identity";
import {
	readExternalAgentAttributionByKey,
	readExternalAgentMcpAttributionBeforeWrite,
	stableAttributionJson,
} from "./attribution";
import { ExternalAgentIdentityError } from "./errors";

export async function recordVerifiedExternalAgentMcpExecution(
	db: DbClient,
	input: {
		id: string;
		organizationId: string;
		principalId: string;
		sessionId: string;
		clientRecordId: string;
		targetId: string;
		metadata?: Record<string, JsonValue>;
		occurredAt: string;
		requestStartedAt?: string;
	},
): Promise<ExternalAgentAttribution> {
	// A credential can expire or rotate while an authenticated request runs.
	const authorizationTime = input.requestStartedAt ?? input.occurredAt;
	const {
		provenanceCertification: _untrustedCertification,
		...providedMetadata
	} = input.metadata ?? {};
	const metadata = {
		...providedMetadata,
		externalAgentClientRecordId: input.clientRecordId,
		provenanceCertification: {
			source: "mcp_gateway",
			verifier: "tedix",
		},
	};
	const authorizedCredential = alias(
		externalAgentMcpCredentials,
		"authorized_credential",
	);
	const authorizedSession = alias(externalAgentSessions, "authorized_session");
	const key = {
		organizationId: input.organizationId,
		targetType: "mcp_execution",
		targetId: input.targetId,
		role: "executor",
		principalId: input.principalId,
	} as const;
	const authorized = db
		.select({
			id: sql<string>`${input.id}`.as("id"),
			organizationId: sql<string>`${input.organizationId}`.as(
				"organization_id",
			),
			principalId: sql<string>`${input.principalId}`.as("principal_id"),
			sessionId: sql<string>`${input.sessionId}`.as("session_id"),
			targetType: sql<"mcp_execution">`'mcp_execution'`.as("target_type"),
			targetId: sql<string>`${input.targetId}`.as("target_id"),
			role: sql<"executor">`'executor'`.as("role"),
			workItemId: sql<null>`NULL`.as("work_item_id"),
			metadata: sql<
				Record<string, JsonValue>
			>`${sql.param(metadata, externalAgentAttributions.metadata)}::jsonb`.as(
				"metadata",
			),
			occurredAt: sql<string>`${input.occurredAt}`.as("occurred_at"),
		})
		.from(authorizedCredential)
		.innerJoin(
			authorizedSession,
			and(
				eq(
					authorizedSession.organizationId,
					authorizedCredential.organizationId,
				),
				eq(authorizedSession.principalId, authorizedCredential.principalId),
				eq(authorizedSession.id, authorizedCredential.sessionId),
			),
		)
		.where(
			and(
				eq(authorizedCredential.organizationId, input.organizationId),
				eq(authorizedCredential.principalId, input.principalId),
				eq(authorizedCredential.sessionId, input.sessionId),
				eq(authorizedCredential.clientRecordId, input.clientRecordId),
				lte(authorizedCredential.issuedAt, authorizationTime),
				gte(authorizedCredential.expiresAt, authorizationTime),
				or(
					isNull(authorizedCredential.revokedAt),
					gte(authorizedCredential.revokedAt, authorizationTime),
				),
				lte(authorizedSession.startedAt, authorizationTime),
				or(
					isNull(authorizedSession.endedAt),
					gte(authorizedSession.endedAt, authorizationTime),
				),
			),
		);
	let existing = await readExternalAgentMcpAttributionBeforeWrite(
		db,
		key,
		input.occurredAt,
	);
	if (!existing) {
		const [inserted] = await db
			.insert(externalAgentAttributions)
			.select(authorized)
			.onConflictDoNothing()
			.returning();
		if (inserted) return inserted;
		existing = await readExternalAgentAttributionByKey(db, key);
	}
	if (
		existing?.sessionId === input.sessionId &&
		existing.workItemId === null &&
		stableAttributionJson(existing.metadata) === stableAttributionJson(metadata)
	) {
		return existing;
	}
	if (existing) {
		throw new ExternalAgentIdentityError(
			"binding_conflict",
			"MCP execution receipt already exists with different details",
		);
	}
	throw new ExternalAgentIdentityError(
		"credential_inactive",
		"MCP execution was not authorized by this credential at occurrence time",
	);
}
