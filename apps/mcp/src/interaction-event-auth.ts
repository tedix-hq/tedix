import { getInternalApiClient } from "@tedix/api-client/internal";
import { validateAuth } from "./auth-helpers";
import { contentFreeMcpException, createMcpLogger } from "./log";
import { InteractionEventError } from "./mcp-events-errors";
import { resolveHumanMcpSelection } from "./human-mcp-grant";
import { resolveMcpExpectedAudience } from "./m2m-token-audience";
import { resolveConnectOrganization } from "./connect-organization";
import { extractAppFromHostname } from "./hostname";
import { resolveAppFromHostname } from "./resolution";

export type InteractionEventCredential = {
	// Private subscription storage only; never return or log this credential.
	authorization: string;
	mcpUrl: string;
	organizationId: string;
	requestId: string;
};

export type EventCallerCredential = {
	authorization: string;
	mcpUrl: string;
	organizationId: string;
};

/**
 * The caller's access is definitely gone: the token was rejected, consent or
 * membership was revoked, a scope or the organization selection was removed,
 * or the app turned events off. Unlike an unreachable check, retrying cannot
 * restore it; only a fresh subscribe by a person with access can.
 */
export class EventAccessDeniedError extends Error {}

const log = createMcpLogger("mcp.events");

class SimulatedEventAuthorizerTimeout extends Error {}

/** Call only with an organization whose live event access has been verified. */
export function simulateEventAuthorizerTimeout(
	env: CloudflareEnv,
	organizationId: string,
) {
	// Private release configuration supplies the UUID of Tedix Checks (test).
	const { MCP_EVENT_AUTHORIZER_TEST_ORG_ID } = env as CloudflareEnv & {
		MCP_EVENT_AUTHORIZER_TEST_ORG_ID?: string;
	};
	if (
		MCP_EVENT_AUTHORIZER_TEST_ORG_ID &&
		organizationId === MCP_EVENT_AUTHORIZER_TEST_ORG_ID
	)
		throw new SimulatedEventAuthorizerTimeout();
}

/**
 * Only a real denial asks for fresh human access (-32024); an unreachable or
 * timed-out check is a retryable error, so a client keeps its consent and
 * tries again.
 */
export function eventAuthorizationError(
	error: unknown,
	deniedMessage: string,
): InteractionEventError {
	if (error instanceof EventAccessDeniedError)
		return new InteractionEventError(-32024, deniedMessage);
	log.warn("Event authorization check unavailable", {
		event:
			error instanceof SimulatedEventAuthorizerTimeout
				? "mcp_event.authorization_test_timeout"
				: "mcp_event.authorization_unavailable",
		outcome: "unavailable",
		error: contentFreeMcpException(error),
	});
	return InteractionEventError.authorizationUnavailable();
}

/**
 * Validate one human OAuth caller for an `events/*` request: the original
 * bearer, its live consent, the selected organization, and one of the scopes
 * that already gate the equivalent tools. Returns an API client bound to that
 * organization and forwarding only that bearer.
 */
export async function authorizeEventCaller(
	env: CloudflareEnv,
	credential: EventCallerCredential,
	requiredScopes: readonly string[],
	options: { requireWebhooks?: boolean } = {},
) {
	const url = new URL(credential.mcpUrl);
	if (
		url.protocol !== "https:" ||
		url.pathname !== "/mcp" ||
		url.search ||
		url.username ||
		url.password
	)
		throw new EventAccessDeniedError("Invalid MCP resource");
	const app = await resolveAppFromHostname(
		extractAppFromHostname(url.hostname, env),
		env,
	);
	const config = app?.metadata?.mcpConfig;
	if (!app || config?.interactionEvents !== true || !config.descopeResourceId)
		throw new EventAccessDeniedError("Interaction events unavailable");
	// Webhook delivery is a separate per-app opt-in, rechecked on every pass.
	if (options.requireWebhooks && config.eventWebhooks !== true)
		throw new EventAccessDeniedError("Event webhooks unavailable");
	const audience = resolveMcpExpectedAudience({
		hostname: url.hostname,
		authMode: config.authMode,
		configuredAudience: config.expectedAudience,
	});
	if (!audience) throw new Error("OAuth resource unavailable");
	// Deliberately exclude all forwarded/service headers. Only the original
	// human bearer can establish a fresh grant; stale scopes are not authority.
	const auth = await validateAuth(
		new Request(url, { headers: { Authorization: credential.authorization } }),
		env,
		{
			hostname: url.hostname,
			expectedAudience: audience,
			mcpServerId: config.descopeResourceId,
		},
	);
	// A 401 or 403 is a rejected or revoked token; other answers (a 503 from an
	// unreachable key set) are retryable.
	if (auth instanceof Response && (auth.status === 401 || auth.status === 403))
		throw new EventAccessDeniedError("Human OAuth rejected");
	if (!auth || auth instanceof Response)
		throw new Error("Human OAuth check unavailable");
	if (
		auth.type !== "oauth" ||
		auth.localDemo === true ||
		auth.payload.entityType === "tedi" ||
		typeof auth.payload.sub !== "string" ||
		typeof auth.payload.exp !== "number"
	)
		throw new EventAccessDeniedError("Human OAuth required");
	const scopes = auth.scopes ?? [];
	if (!requiredScopes.some((scope) => scopes.includes(scope)))
		throw new EventAccessDeniedError("Event read consent required");
	const resolved = await resolveHumanMcpSelection(auth.payload, env, {
		audience,
		accessTokenDigest: auth.accessTokenDigest,
		mcpServerId: config.descopeResourceId,
		multiOrganization: config.multiOrgConsent === true,
	});
	if (!resolved.ok) {
		// Revoked consent, a removed membership or a replaced selection is final.
		if (!resolved.unavailable)
			throw new EventAccessDeniedError("Current consent revoked");
		throw new Error("Current consent unavailable");
	}
	const selection = resolved.selection;
	const org = resolveConnectOrganization(selection, credential.organizationId);
	if (
		org.organizationId !== credential.organizationId ||
		(config.multiOrgConsent !== true &&
			app.app.organizationId !== org.organizationId)
	)
		throw new EventAccessDeniedError("Organization not selected");
	const client = getInternalApiClient(env, {
		organizationId: org.organizationId,
		headers: {
			"X-Forwarded-Authorization": credential.authorization,
			"X-Tedix-Caller-Type": "mcp-edge-user",
			"X-Tedix-Mcp-Caller-Scopes": scopes.join(" "),
		},
	});
	return {
		client,
		organizationId: org.organizationId,
		owner: auth.payload.sub,
		expiresAt: auth.payload.exp * 1000,
	};
}

/** Recheck the original credential, live grant and exact resource on EVERY delivery. */
export async function authorizeInteractionEvent(
	env: CloudflareEnv,
	credential: InteractionEventCredential,
	simulateTimeout = false,
): Promise<{ owner: string; expiresAt: number }> {
	const { client, organizationId, owner, expiresAt } =
		await authorizeEventCaller(env, credential, ["mcp:messaging.read"]);
	const result = await client.workInteractions
		.get({ requestId: credential.requestId, responseLimit: 1 })
		.catch((error: unknown) => {
			const status = (error as { status?: unknown } | null)?.status;
			if (status === 401 || status === 403 || status === 404)
				throw new EventAccessDeniedError("Interaction not accessible");
			throw error;
		});
	if (
		result.request.orgId !== organizationId ||
		result.request.id !== credential.requestId
	)
		throw new EventAccessDeniedError("Interaction scope mismatch");
	if (simulateTimeout === true)
		simulateEventAuthorizerTimeout(env, organizationId);
	return { owner, expiresAt };
}
