import { coreTable } from "../../core-store/client";
import { and, desc, eq, gt } from "drizzle-orm";
import type { DbClient } from "../../client";
import {
	type ExternalAgentMcpCredential,
	externalAgentMcpCredentials as d1ExternalAgentMcpCredentials,
} from "../../schema/external-agent-identity";

/**
 * Includes expired rows because their verified provider clients can still be
 * reused to issue a fresh token.
 */
export async function listActiveExternalAgentMcpCredentials(
	db: DbClient,
	params: {
		organizationId: string;
		principalId: string;
		sessionId: string;
		mcpServerId: string;
	},
): Promise<ExternalAgentMcpCredential[]> {
	const externalAgentMcpCredentials = coreTable(
		db,
		d1ExternalAgentMcpCredentials,
	);
	return db
		.select()
		.from(externalAgentMcpCredentials)
		.where(
			and(
				eq(externalAgentMcpCredentials.organizationId, params.organizationId),
				eq(externalAgentMcpCredentials.principalId, params.principalId),
				eq(externalAgentMcpCredentials.sessionId, params.sessionId),
				eq(externalAgentMcpCredentials.mcpServerId, params.mcpServerId),
				eq(externalAgentMcpCredentials.status, "active"),
			),
		)
		.orderBy(
			desc(externalAgentMcpCredentials.issuedAt),
			desc(externalAgentMcpCredentials.id),
		)
		.limit(100);
}

/** Bounded inventory candidates; callers must independently verify each session. */
export async function listMachinePolicyInventoryCandidates(
	db: DbClient,
	input: { organizationId: string; now: string },
) {
	const externalAgentMcpCredentials = coreTable(
		db,
		d1ExternalAgentMcpCredentials,
	);
	return db
		.select({
			principalId: externalAgentMcpCredentials.principalId,
			sessionId: externalAgentMcpCredentials.sessionId,
			clientRecordId: externalAgentMcpCredentials.clientRecordId,
		})
		.from(externalAgentMcpCredentials)
		.where(
			and(
				eq(externalAgentMcpCredentials.organizationId, input.organizationId),
				eq(externalAgentMcpCredentials.status, "active"),
				gt(externalAgentMcpCredentials.expiresAt, input.now),
			),
		)
		.orderBy(desc(externalAgentMcpCredentials.issuedAt))
		.limit(100);
}

/**
 * Includes expired rows so retirement can still delete their provider clients.
 * After the session ends, the reaper handles rows beyond this batch as they expire.
 */
export async function listActiveExternalAgentMcpCredentialsForSession(
	db: DbClient,
	params: {
		organizationId: string;
		principalId: string;
		sessionId: string;
	},
): Promise<ExternalAgentMcpCredential[]> {
	const externalAgentMcpCredentials = coreTable(
		db,
		d1ExternalAgentMcpCredentials,
	);
	return db
		.select()
		.from(externalAgentMcpCredentials)
		.where(
			and(
				eq(externalAgentMcpCredentials.organizationId, params.organizationId),
				eq(externalAgentMcpCredentials.principalId, params.principalId),
				eq(externalAgentMcpCredentials.sessionId, params.sessionId),
				eq(externalAgentMcpCredentials.status, "active"),
			),
		)
		.orderBy(
			desc(externalAgentMcpCredentials.issuedAt),
			desc(externalAgentMcpCredentials.id),
		)
		.limit(100);
}
