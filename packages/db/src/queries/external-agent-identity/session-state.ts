import { anyIds, coreStore } from "../../core-store/dialect";
import { coreTable } from "../../core-store/client";
import { and, eq, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import type { DbQueryClient } from "../../query-client";
import {
	type ExternalAgentSession,
	externalAgentSessions as d1ExternalAgentSessions,
} from "../../schema/external-agent-identity";
import {
	ExternalAgentIdentityError,
	getExternalAgentPrincipal,
} from "./principals";

export async function getExternalAgentSession(
	db: DbClient,
	params: { organizationId: string; principalId: string; sessionId: string },
): Promise<ExternalAgentSession | null> {
	const externalAgentSessions = coreTable(db, d1ExternalAgentSessions);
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

type ListExternalAgentSessionHarnessesParams = {
	organizationId: string;
	sessionIds: string[];
};
type ListExternalAgentSessionHarnessesResult = Pick<
	ExternalAgentSession,
	"id" | "principalId" | "harness"
>;

export function buildExternalAgentSessionHarnessesByIdsStatement(
	db: DbQueryClient,
	params: { organizationId: string; sessionIds: readonly string[] },
) {
	const externalAgentSessions = coreTable(db, d1ExternalAgentSessions);
	return db
		.select({
			id: externalAgentSessions.id,
			principalId: externalAgentSessions.principalId,
			harness: externalAgentSessions.harness,
		})
		.from(externalAgentSessions)
		.where(
			and(
				// D1's planner prefers an organization index over the primary key
				// for `id IN json_each(...)` and reads every session of the
				// organization; the unary plus keeps it on the primary key.
				coreStore(db) === "d1"
					? sql`+${externalAgentSessions.organizationId} = ${params.organizationId}`
					: eq(externalAgentSessions.organizationId, params.organizationId),
				anyIds(db, externalAgentSessions.id, params.sessionIds),
			),
		);
}

export async function listExternalAgentSessionHarnessesByIds(
	db: DbQueryClient,
	params: ListExternalAgentSessionHarnessesParams,
): Promise<ListExternalAgentSessionHarnessesResult[]> {
	const ids = [...new Set(params.sessionIds)];
	if (!ids.length) return [];
	return buildExternalAgentSessionHarnessesByIdsStatement(db, {
		organizationId: params.organizationId,
		sessionIds: ids,
	});
}
