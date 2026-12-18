import type { ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import { callApiRpc } from "../lib/rpc";
import type { ToolExecutionContext } from "./handler-types";

export const EMBEDDED_SESSION_REQUIRED_MESSAGE =
	"This tool only runs inside the provider's embedded assistant, where the signed-in host user's delegation authorizes the tenant connection. A delegated tedi, Home run or CLI session cannot borrow that credential. Ask the question in the embedded assistant instead.";

const DENIED_MESSAGE = "Embedded host delegation denied";

export const UNAVAILABLE_MESSAGE =
	"Embedded host delegation is temporarily unavailable";

const LOOKUP_TIMEOUT_MS = 10_000;

/** The lookup could not answer (5xx, network, timeout); not a refusal. */
export class EmbeddedHostDelegationUnavailableError extends Error {
	constructor() {
		super(UNAVAILABLE_MESSAGE);
		this.name = "EmbeddedHostDelegationUnavailableError";
	}
}

function unavailable(
	ctx: ToolExecutionContext<ToolConfig>,
	reason: string,
	error?: unknown,
): Error {
	console.warn("embedded_host_delegation.unavailable", {
		reason,
		toolId: ctx.toolId,
		requestId: ctx.requestId,
		...(error instanceof Error ? { errorName: error.name } : {}),
	});
	return new EmbeddedHostDelegationUnavailableError();
}

/** Callers get one generic message; the log line carries the branch's reason. */
function deny(ctx: ToolExecutionContext<ToolConfig>, reason: string): Error {
	console.warn("embedded_host_delegation.denied", {
		reason,
		toolId: ctx.toolId,
		requestId: ctx.requestId,
	});
	return new Error(DENIED_MESSAGE);
}

/**
 * A source app with `mcpConfig.embeddedHostDelegation` lends its provider-org
 * credential to another organization only through a verified embedded-session
 * token: the provider call also carries the host user's signed assertion.
 * Without that token a foreign caller's tenant lookup can never succeed, so
 * callers refuse up front instead of spending rounds on "credential not found".
 * The provider's own organization keeps its ordinary credential path.
 */
export function toolRequiresEmbeddedSession(input: {
	config: unknown;
	appMetadata: Record<string, unknown> | null | undefined;
	appOrganizationId: string | null | undefined;
	callerOrganizationId: string | null | undefined;
}): boolean {
	const { config, appMetadata, appOrganizationId, callerOrganizationId } =
		input;
	if (!config || typeof config !== "object") return false;
	const record = config as Record<string, unknown>;
	let providerOrganizationId: string | true;
	const marker = record._sourceEmbeddedHostDelegation;
	if (marker === true || (typeof marker === "string" && marker)) {
		providerOrganizationId = marker;
	} else {
		if (record._sourceAppId !== undefined) return false;
		const auth = record.auth as Record<string, unknown> | undefined;
		const mcpConfig = appMetadata?.mcpConfig as
			| Record<string, unknown>
			| undefined;
		if (auth?.type !== "connection" || !mcpConfig?.embeddedHostDelegation)
			return false;
		providerOrganizationId = appOrganizationId || true;
	}
	return (
		providerOrganizationId === true ||
		!callerOrganizationId ||
		callerOrganizationId !== providerOrganizationId
	);
}

/** Original signed browser token is private request metadata, never a tool argument. */
export async function resolveEmbeddedHostDelegation(
	ctx: ToolExecutionContext<ToolConfig>,
	config: ToolConfig,
): Promise<
	| {
			token: string;
			providerOrganizationId: string;
			connectionProviderId: string;
			connectionScopes: string[];
			authHeader: string;
			authTemplate: string;
			audience: string;
			expiresAt: number;
	  }
	| undefined
> {
	const token = ctx.requestMeta?.["tedix/embedded-session"];
	if (token === undefined) return undefined;
	const caller = ctx.callerIdentity;
	if (
		typeof token !== "string" ||
		!token ||
		!caller?.tediId ||
		!caller.organizationId ||
		!["tedi", "service"].includes(caller.authType) ||
		!ctx.callable
	) {
		throw deny(ctx, "caller_context");
	}
	if (!config.baseUrl || config.auth?.type !== "connection") {
		throw deny(ctx, "config_invalid");
	}
	const source = (config as unknown as Record<string, unknown>)._sourceAppId;
	const sourceAppId = typeof source === "string" ? source : ctx.app.id;
	let audience: string;
	try {
		audience = new URL(config.baseUrl).origin;
	} catch {
		throw deny(ctx, "base_url_invalid");
	}
	if (!audience.startsWith("https://")) throw deny(ctx, "audience_not_https");
	let data: unknown;
	let status: number;
	try {
		({ data, status } = await callApiRpc(
			ctx.env,
			"tedis/resolveEmbeddedHostDelegation",
			{
				token,
				tediId: caller.tediId,
				organizationId: caller.organizationId,
				sourceAppId,
				callable: ctx.callable,
				audience,
			},
			{
				serviceBinding: true,
				timeoutMs: LOOKUP_TIMEOUT_MS,
				signal: ctx.signal,
				headers: {
					"X-Tedix-Org-Id": caller.organizationId,
					"X-Tedix-Tedi-Id": caller.tediId,
					"X-Tedix-Mcp-Tool-Id": ctx.toolId,
				},
			},
		));
	} catch (error) {
		ctx.signal?.throwIfAborted();
		throw unavailable(ctx, "resolve_threw", error);
	}
	if (status === 0 || status >= 500) {
		throw unavailable(ctx, `resolve_status_${status}`);
	}
	if (status !== 200) throw deny(ctx, `resolve_status_${status}`);
	if (!data || typeof data !== "object") throw deny(ctx, "malformed_grant");
	const result = data as Record<string, unknown>;
	if (
		typeof result.token !== "string" ||
		!result.token ||
		typeof result.providerOrganizationId !== "string" ||
		!result.providerOrganizationId ||
		typeof result.connectionProviderId !== "string" ||
		!result.connectionProviderId ||
		!Array.isArray(result.connectionScopes) ||
		!result.connectionScopes.every((scope) => typeof scope === "string") ||
		typeof result.authHeader !== "string" ||
		!/^[A-Za-z0-9-]+$/.test(result.authHeader) ||
		result.authHeader.toLowerCase() === "x-tedix-host-delegation" ||
		typeof result.authTemplate !== "string" ||
		!result.authTemplate.includes("{token}") ||
		/[\r\n]/.test(result.authTemplate) ||
		result.audience !== audience ||
		typeof result.expiresAt !== "number" ||
		result.expiresAt <= Date.now() / 1000
	)
		throw deny(ctx, "malformed_grant");
	return {
		token: result.token,
		providerOrganizationId: result.providerOrganizationId,
		connectionProviderId: result.connectionProviderId,
		connectionScopes: result.connectionScopes as string[],
		authHeader: result.authHeader,
		authTemplate: result.authTemplate,
		audience,
		expiresAt: result.expiresAt,
	};
}

/** An upstream echo must not expose the private provider assertion to the model. */
export function redactDelegationResponse(
	value: unknown,
	token: string,
): unknown {
	if (typeof value === "string") return value.split(token).join("<redacted>");
	if (Array.isArray(value))
		return value.map((item) => redactDelegationResponse(item, token));
	if (value && typeof value === "object")
		return Object.fromEntries(
			Object.entries(value).map(([key, item]) => [
				key.split(token).join("<redacted>"),
				redactDelegationResponse(item, token),
			]),
		);
	return value;
}
