import { pgTextArray } from "../../core-store/pg-sql";
import { externalAgentSessions } from "../../schema-pg/tables/external-agents";
import { and, eq, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import type { DbQueryClient } from "../../query-client";
import { type ExternalAgentSession } from "../../schema/external-agent-identity";
import { ExternalAgentIdentityError } from "./errors";
import { getExternalAgentPrincipal } from "./principal-reads";

export async function getExternalAgentSession(
	db: DbClient,
	params: { organizationId: string; principalId: string; sessionId: string },
): Promise<ExternalAgentSession | null> {
	const rows = await db
		.select()
		.from(externalAgentSessions)
		.where(
			and(
				eq(externalAgentSessions.organizationId, params.organizationId),
				eq(externalAgentSessions.principalId, params.principalId),
				eq(externalAgentSessions.id, params.sessionId),
			),
		)
		.limit(1);
	return rows[0] ?? null;
}

export async function diagnoseMutableSession(
	db: DbClient,
	params: { organizationId: string; principalId: string; sessionId: string },
	options: { requireActivePrincipal?: boolean } = {},
): Promise<never> {
	const principal = await getExternalAgentPrincipal(db, params);
	if (!principal) {
		throw new ExternalAgentIdentityError(
			"principal_not_found",
			"External-agent principal not found",
		);
	}
	if (
		options.requireActivePrincipal !== false &&
		principal.status !== "active"
	) {
		throw new ExternalAgentIdentityError(
			"principal_inactive",
			`External-agent principal is ${principal.status}`,
		);
	}
	const session = await getExternalAgentSession(db, params);
	if (!session) {
		throw new ExternalAgentIdentityError(
			"session_not_found",
			"External Agent-Session not found",
		);
	}
	throw new ExternalAgentIdentityError(
		"session_ended",
		"External Agent-Session has ended",
	);
}

export function buildExternalAgentSessionHarnessesByIdsStatement(
	db: DbQueryClient,
	params: { organizationId: string; sessionIds: readonly string[] },
) {
	return db
		.select({
			id: externalAgentSessions.id,
			principalId: externalAgentSessions.principalId,
			harness: externalAgentSessions.harness,
		})
		.from(externalAgentSessions)
		.where(
			and(
				eq(externalAgentSessions.organizationId, params.organizationId),
				sql`${externalAgentSessions.id} = ANY(${pgTextArray(params.sessionIds)}::text[])`,
			),
		);
}
