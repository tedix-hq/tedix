import { decodeTokenUnsafe } from "@tedix/auth/jwt";
import { verifyExchangedToken } from "@tedix/auth/token-exchange";
import { parseTedixMcpAudience } from "@tedix/auth/aih-audiences";
import { resolveAuthorizedExternalAgentMcpSession } from "@tedix/db/queries/external-agent-identity/mcp-credentials";
import { consumeExternalAgentExchangeBudget } from "@tedix/db/queries/external-agent-identity/sessions";
import { durableObjectStubByName } from "@tedix/worker-kit/durable-objects";
import type { MachineConnectionDO } from "../../services/machine-connection-do";
import {
	type BaseContext,
	createError,
	createUnavailableError,
	ErrorCodes,
} from "../orpc";

/**
 * Verify a session bearer presented to retarget another Tedix MCP resource.
 * The bearer must still verify for its own audience and its credential row
 * must be live. The caller issues the new bearer for the returned
 * organization with the same subject and actor, narrowed scopes, and an
 * expiry no later than `notAfter`.
 */
export async function resolveSessionBearerRetarget(
	input: {
		organizationId?: string;
		principalId: string;
		sessionId: string;
		scopes: string[];
	},
	context: BaseContext,
	bearer: string,
): Promise<{ organizationId: string; notAfter: number }> {
	const audience = decodeTokenUnsafe(bearer)?.aud;
	let claims: Awaited<ReturnType<typeof verifyExchangedToken>>;
	try {
		if (typeof audience !== "string" || !parseTedixMcpAudience(audience))
			throw new Error("Invalid audience");
		claims = await verifyExchangedToken(bearer, {
			secret: context.env.PLATFORM_SERVICE_TOKEN,
			audience,
		});
	} catch {
		throw createError(ErrorCodes.UNAUTHORIZED, "Invalid session bearer");
	}
	if (
		claims.sub !== `external-agent-session:${input.sessionId}` ||
		claims.act.sub !== `external-agent:${input.principalId}` ||
		claims.act.act ||
		(input.organizationId && input.organizationId !== claims.organizationId)
	)
		throw createError(
			ErrorCodes.UNAUTHORIZED,
			"Session bearer is for another session",
		);
	if (!input.scopes.every((scope) => claims.scopes.includes(scope)))
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Requested scopes exceed the session bearer",
		);
	const live = await resolveAuthorizedExternalAgentMcpSession(context.db, {
		organizationId: claims.organizationId,
		principalId: input.principalId,
		sessionId: input.sessionId,
		clientRecordId: `session:${claims.jti}`,
		now: new Date().toISOString(),
	});
	if (!live)
		throw createError(ErrorCodes.UNAUTHORIZED, "Session bearer is revoked");
	return { organizationId: claims.organizationId, notAfter: claims.expiresAt };
}

/**
 * Spend one exchange from this minute's budget. A failed counter call is
 * retried once on a fresh stub, then charged to the shared table directly:
 * that table already holds any minute the counter reserved, so the fallback
 * still fails closed. A store outage becomes a retryable 503, not a 500.
 */
export async function consumeExchangeBudget(
	context: BaseContext,
	organizationId: string,
	principalId: string,
): Promise<boolean> {
	const nowMs = Date.now();
	const namespace = (
		context.env as {
			MACHINE_CONNECTIONS?: DurableObjectNamespace<MachineConnectionDO>;
		}
	).MACHINE_CONNECTIONS;
	if (namespace) {
		const name = `external-agent-exchange:${JSON.stringify([organizationId, principalId])}`;
		for (let attempt = 1; attempt <= 2; attempt++) {
			try {
				return await durableObjectStubByName(
					namespace,
					context.env,
					name,
				).consumeExternalAgentExchange(
					organizationId,
					principalId,
					Math.floor(nowMs / 60_000),
				);
			} catch {
				console.warn({
					event: "external_agent_exchange_counter_failed",
					organizationId,
					principalId,
					attempt,
				});
			}
		}
	}
	try {
		return await consumeExternalAgentExchangeBudget(context.db, {
			organizationId,
			principalId,
			nowMs,
		});
	} catch {
		throw createUnavailableError(
			"external_agent_exchange_budget_unavailable",
			"The exchange rate limit is temporarily unavailable; retry shortly",
		);
	}
}
