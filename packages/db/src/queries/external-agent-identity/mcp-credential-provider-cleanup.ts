import { jsonWrite } from "../../core-store/dialect";
import { coreTable } from "../../core-store/client";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import {
	externalAgentBindingCleanup as d1ExternalAgentBindingCleanup,
	externalAgentMcpCredentials as d1ExternalAgentMcpCredentials,
	externalAgentPrincipals as d1ExternalAgentPrincipals,
} from "../../schema/external-agent-identity";
import { noOutstandingProviderCleanup } from "./mcp-credential-reaping";
import { ExternalAgentIdentityError } from "./errors";

export async function listPendingExternalAgentProviderCleanup(
	db: DbClient,
	params: { organizationId: string; principalId: string },
) {
	const externalAgentMcpCredentials = coreTable(
		db,
		d1ExternalAgentMcpCredentials,
	);
	const bindingCleanup = coreTable(db, d1ExternalAgentBindingCleanup);
	const pending = db
		.select({
			clientRecordId: externalAgentMcpCredentials.clientRecordId,
			mcpServerId: externalAgentMcpCredentials.mcpServerId,
			queuedAt: externalAgentMcpCredentials.issuedAt,
		})
		.from(externalAgentMcpCredentials)
		.where(
			and(
				eq(externalAgentMcpCredentials.organizationId, params.organizationId),
				eq(externalAgentMcpCredentials.principalId, params.principalId),
				eq(externalAgentMcpCredentials.status, "revoked"),
				isNull(externalAgentMcpCredentials.providerCleanupAt),
			),
		)
		.unionAll(
			db
				.select({
					clientRecordId: bindingCleanup.clientRecordId,
					mcpServerId: bindingCleanup.mcpServerId,
					queuedAt: bindingCleanup.queuedAt,
				})
				.from(bindingCleanup)
				.where(
					and(
						eq(bindingCleanup.organizationId, params.organizationId),
						eq(bindingCleanup.principalId, params.principalId),
						isNull(bindingCleanup.cleanedAt),
					),
				),
		)
		.as("pending_cleanup");
	return db
		.select({
			clientRecordId: pending.clientRecordId,
			mcpServerId: pending.mcpServerId,
		})
		.from(pending)
		.orderBy(pending.queuedAt)
		.limit(500);
}

export async function finishExternalAgentProviderCleanup(
	db: DbClient,
	params: { organizationId: string; principalId: string; failed: boolean },
) {
	const externalAgentPrincipals = coreTable(db, d1ExternalAgentPrincipals);
	const [row] = await db
		.update(externalAgentPrincipals)
		.set({
			metadata: sql`CASE WHEN ${noOutstandingProviderCleanup(db)} THEN ${jsonWrite(db, externalAgentPrincipals.metadata, ["providerCleanup"], "done")} ELSE ${jsonWrite(db, externalAgentPrincipals.metadata, ["providerCleanup"], params.failed ? "failed" : "pending")} END`,
		})
		.where(
			and(
				eq(externalAgentPrincipals.organizationId, params.organizationId),
				eq(externalAgentPrincipals.id, params.principalId),
			),
		)
		.returning();
	if (!row)
		throw new ExternalAgentIdentityError(
			"principal_not_found",
			"External-agent principal not found",
		);
	return row;
}
