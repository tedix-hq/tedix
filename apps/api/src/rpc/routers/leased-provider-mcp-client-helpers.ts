import {
	deleteDescopeMcpServerClients,
	searchDescopeMcpServerClients,
	type McpServerClientRecord,
} from "@tedix/auth/aih-client";
import { isLocalExternalAgentCredential } from "@tedix/auth/external-agent-credential";
import { markExternalAgentMcpCredentialsReaped } from "@tedix/db/queries/external-agent-identity/mcp-credential-reaping";
import { forgetMcpServerClients } from "../../lib/provider-facts-cache";
import { safeExceptionTopology } from "../../lib/safe-log-metadata";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import type { requireAihEnv } from "./descope-aih-env";

export function resolveIssuedMcpLifetime(expiresIn: number, issuedAt: Date) {
	// The provider token may outlive Tedix's credential; live authorization
	// checks the persisted deadline on every request.
	const expiresAtMs = issuedAt.getTime() + Math.min(expiresIn, 600) * 1_000;
	const remaining = Math.floor((expiresAtMs - Date.now()) / 1_000);
	if (remaining <= 0)
		throw createError(
			ErrorCodes.UNAUTHORIZED,
			"enrollment_expired: External-agent enrollment has expired",
			{ rejectionCode: "enrollment_expired" },
		);
	return {
		expiresAt: new Date(expiresAtMs).toISOString(),
		expiresIn: remaining,
	};
}

// Emit the start before awaiting: a canceled Worker cannot log a final duration.
// Cloudflare supplies request/trace IDs; never include arguments, results or errors.
export async function measureMcpIssuancePhase<T>(
	phase: string,
	operation: () => Promise<T>,
): Promise<T> {
	const startedAt = Date.now();
	const emit = (status: "started" | "succeeded" | "failed") => {
		try {
			console.info({
				event: "external_agent_mcp_issuance_phase",
				phase,
				status,
				elapsedMs: Date.now() - startedAt,
			});
		} catch {
			// Logging must not change credential issuance or cleanup.
		}
	};
	emit("started");
	try {
		const result = await operation();
		emit("succeeded");
		return result;
	} catch (error) {
		emit("failed");
		throw error;
	}
}

/** Newest client-id rows searched one by one before giving up on reuse. */
export const TARGETED_CLIENT_SEARCH_LIMIT = 8;
const TARGETED_CLIENT_SEARCH_CONCURRENCY = 4;

/**
 * Look up each client by its OAuth client id, a few at a time, stopping once
 * `done` accepts what was found. One failed lookup fails the whole search.
 */
export async function searchExternalAgentMcpClientsByClientId(
	aihEnv: ReturnType<typeof requireAihEnv>,
	mcpServerId: string,
	clientIds: readonly string[],
	deadline: number,
	done: (found: McpServerClientRecord[]) => boolean,
): Promise<McpServerClientRecord[]> {
	const found: McpServerClientRecord[] = [];
	for (
		let i = 0;
		i < clientIds.length;
		i += TARGETED_CLIENT_SEARCH_CONCURRENCY
	) {
		const batch = await Promise.all(
			clientIds
				.slice(i, i + TARGETED_CLIENT_SEARCH_CONCURRENCY)
				.map((clientId) =>
					searchDescopeMcpServerClients(
						aihEnv,
						{ mcpServerId, clientId },
						{ deadline, timeoutMs: 3_000 },
					),
				),
		);
		for (const client of batch.flat())
			if (!found.some((known) => known.id === client.id)) found.push(client);
		if (done(found)) break;
	}
	return found;
}

/**
 * Delete clients a fresh client just replaced and revoke their rows. A failed
 * delete leaves the row active, so the hourly reaper removes it at expiry.
 */
export async function supersedeDriftedExternalAgentMcpClients(
	context: BaseContext,
	aihEnv: ReturnType<typeof requireAihEnv>,
	input: {
		organizationId: string;
		principalId: string;
		sessionId: string;
		mcpServerId: string;
		replacementClientRecordId: string;
		clientRecordIds: string[];
	},
): Promise<void> {
	const ids = input.clientRecordIds.filter(
		(id) => !isLocalExternalAgentCredential(id),
	);
	const outcome = { deleted: 0, revoked: 0, failed: false };
	try {
		await deleteDescopeMcpServerClients(aihEnv, {
			ids,
			mcpServerId: input.mcpServerId,
		});
		outcome.deleted = ids.length;
		for (const id of ids) forgetMcpServerClients(input.mcpServerId, id);
		outcome.revoked = await markExternalAgentMcpCredentialsReaped(context.db, {
			clientRecordIds: ids,
			revokedAt: new Date().toISOString(),
		});
	} catch (error) {
		outcome.failed = true;
		console.error(
			"[ExternalAgentIdentity] superseded MCP client cleanup failed",
			{
				exception: safeExceptionTopology(error),
			},
		);
	}
	console.warn(
		JSON.stringify({
			event: "external-agent-mcp-client-superseded",
			organizationId: input.organizationId,
			principalId: input.principalId,
			sessionId: input.sessionId,
			mcpServerId: input.mcpServerId,
			replacementClientRecordId: input.replacementClientRecordId,
			supersededClientRecordIds: ids,
			...outcome,
		}),
	);
}
