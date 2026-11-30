import { and, eq } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import type { DbQueryClient } from "../../query-client";
import { externalAgentWorkloadTokenUses as d1ExternalAgentWorkloadTokenUses } from "../../schema/external-agent-identity";

export interface ConsumeExternalAgentWorkloadTokenParams {
	id: string;
	organizationId: string;
	principalId: string;
	issuer: string;
	subject: string;
	audience: string;
	jti: string;
	externalSessionKey: string;
	tokenIssuedAt: string;
	tokenExpiresAt: string;
	consumedAt: string;
}

/** Atomically returns false when the issuer+jti assertion was already used. */
export async function consumeExternalAgentWorkloadToken(
	db: DbQueryClient,
	params: ConsumeExternalAgentWorkloadTokenParams,
): Promise<boolean> {
	const externalAgentWorkloadTokenUses = coreTable(
		db,
		d1ExternalAgentWorkloadTokenUses,
	);
	const rows = await db
		.insert(externalAgentWorkloadTokenUses)
		.values(params)
		.onConflictDoNothing({
			target: [
				externalAgentWorkloadTokenUses.issuer,
				externalAgentWorkloadTokenUses.jti,
			],
		})
		.returning({ id: externalAgentWorkloadTokenUses.id });
	return rows.length === 1;
}

/** Read the recorded use of an issuer+jti assertion already consumed. */
export async function findExternalAgentWorkloadTokenUse(
	db: DbQueryClient,
	params: { issuer: string; jti: string },
) {
	const externalAgentWorkloadTokenUses = coreTable(
		db,
		d1ExternalAgentWorkloadTokenUses,
	);
	const rows = await db
		.select({
			id: externalAgentWorkloadTokenUses.id,
			organizationId: externalAgentWorkloadTokenUses.organizationId,
			principalId: externalAgentWorkloadTokenUses.principalId,
		})
		.from(externalAgentWorkloadTokenUses)
		.where(
			and(
				eq(externalAgentWorkloadTokenUses.issuer, params.issuer),
				eq(externalAgentWorkloadTokenUses.jti, params.jti),
			),
		)
		.limit(1);
	return rows[0];
}
