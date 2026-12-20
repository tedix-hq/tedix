import { jsonParameter } from "../../core-store/dialect";
import { coreTable } from "../../core-store/client";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { and, eq, gte, isNull, lte, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import type { DbClient } from "../../client";
import { getLogStores } from "../../log-stores";
import {
	type ExternalAgentAttribution,
	externalAgentAttributions as d1ExternalAgentAttributions,
	externalAgentMcpCredentials as d1ExternalAgentMcpCredentials,
	externalAgentSessions as d1ExternalAgentSessions,
} from "../../schema/external-agent-identity";
import {
	insertMcpAttributionInLogs,
	readExternalAgentAttributionByKey,
	readExternalAgentMcpAttributionBeforeWrite,
	requireMcpAttributionLogs,
	reserveCoreMcpAttributionKey,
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
	routeMcpToLogs = false,
): Promise<ExternalAgentAttribution> {
	// A credential can expire or rotate while an authenticated request runs.
	const authorizationTime = input.requestStartedAt ?? input.occurredAt;
	const externalAgentAttributions = coreTable(db, d1ExternalAgentAttributions);
	const externalAgentMcpCredentials = coreTable(
		db,
		d1ExternalAgentMcpCredentials,
	);
	const externalAgentSessions = coreTable(db, d1ExternalAgentSessions);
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
			>`${jsonParameter(db, metadata)}`.as("metadata"),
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
	const insertCore = async () => {
		const [inserted] = await db
			.insert(externalAgentAttributions)
			.select(authorized)
			.onConflictDoNothing()
			.returning();
		return inserted;
	};
	// A routed insert is conflict-checked on the active partition itself, so
	// the pre-read skips it. A core insert needs no partition read for a recent
	// occurrence. A conflict or an empty insert falls back to the full read
	// below.
	let existing = await readExternalAgentMcpAttributionBeforeWrite(
		db,
		key,
		input.occurredAt,
		routeMcpToLogs,
		routeMcpToLogs ? getLogStores(db)?.logs : undefined,
	);
	if (!existing) {
		let routed = false;
		if (!routeMcpToLogs) {
			const inserted = await insertCore();
			if (inserted) return inserted;
		} else if ((await authorized.limit(1))[0]) {
			routed = true;
			const logs = requireMcpAttributionLogs(db);
			// A gateway receipt with an immutable review context is authority-bearing.
			if ("reputationContext" in metadata) {
				if (await reserveCoreMcpAttributionKey(logs, key)) {
					const inserted = await insertCore();
					if (inserted) return inserted;
				}
			} else {
				const inserted = await insertMcpAttributionInLogs(logs, {
					...key,
					id: input.id,
					sessionId: input.sessionId,
					workItemId: null,
					metadata,
					occurredAt: input.occurredAt,
				});
				if (inserted) return inserted;
			}
		}
		existing = await readExternalAgentAttributionByKey(db, key);
		if (routed && !existing) {
			throw new Error("MCP attribution destination did not commit a receipt");
		}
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
