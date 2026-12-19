import {
	callRpc,
	RpcCallError,
	serviceBindingFetch,
} from "@tedix/api-client/internal";
import {
	EXTERNAL_AGENT_SESSION_BEARER_HEADER,
	ExternalAgentCredentialAudienceInputSchema,
} from "@tedix/api-contract/contracts/external-agent-credential-schemas";
import {
	EXTERNAL_AGENT_WORKLOAD_EXCHANGE_CALLER,
	ExternalAgentSessionExchangeInputSchema,
	ExternalAgentSessionExchangeOutputSchema,
} from "@tedix/api-contract/contracts/external-agent-session-schemas";
import { decodeTokenUnsafe } from "@tedix/auth/jwt";
import { readBoundedRequestBody } from "@tedix/mcp-shared/transport-body";

/** A stalled API answers sign-in with 502 instead of hanging it. */
const API_TIMEOUT_MS = 10_000;

const RESPONSE_HEADERS = {
	"Cache-Control": "no-store",
	"Content-Type": "application/json",
} as const;

function jsonResponse(body: unknown, status: number): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: RESPONSE_HEADERS,
	});
}

type SessionExchangeRejectionCode =
	| "session_backend_unavailable"
	| "credential_issuance_in_progress"
	| "credential_binding_mismatch"
	| "immutable_session_conflict"
	| "enrollment_expired"
	| "exchange_rate_limited"
	| "principal_inactive"
	| "principal_not_found"
	| "session_ended"
	| "workload_assertion_consumed";

/**
 * Fixed public wording per classified rejection. Upstream RPC detail never
 * reaches the client; a bare "rejected" hides which of several unrelated
 * causes (a reused session key, an ended session, an inactive principal)
 * stopped the sign-in, and every harness lane then retries blindly.
 */
const REJECTION_MESSAGES: Record<SessionExchangeRejectionCode, string> = {
	session_backend_unavailable:
		"Session backend unavailable; retry shortly with the same session",
	credential_issuance_in_progress: "Credential issuance is busy; retry shortly",
	credential_binding_mismatch:
		"External-agent credential does not match the registered principal",
	immutable_session_conflict:
		"This Agent-Session key is already registered with a different principal, harness version, or model; reuse the registered values or start a fresh session key",
	enrollment_expired: "The cloud agent enrollment has expired",
	exchange_rate_limited: "Session exchange rate limit exceeded; retry shortly",
	principal_inactive: "External-agent principal is not active",
	principal_not_found: "External-agent principal not found",
	session_ended: "This Agent-Session has ended and cannot be reopened",
	workload_assertion_consumed:
		"This workload assertion was already consumed; retry with a fresh assertion",
};

function sessionExchangeRejectionCode(
	error: RpcCallError,
): SessionExchangeRejectionCode | undefined {
	if (error.status === 503) return "session_backend_unavailable";
	let message = error.detail;
	try {
		const parsed: unknown = JSON.parse(error.detail);
		if (parsed && typeof parsed === "object" && "message" in parsed) {
			message = typeof parsed.message === "string" ? parsed.message : "";
		}
	} catch {
		// Plain RPC error messages are also supported; no detail is returned.
	}
	// A GitHub OIDC `sub` other than the principal's credentialBindingId.
	if (
		error.status === 401 &&
		error.path === "externalAgentIdentity/authorizeWorkloadSession" &&
		message === "Workload identity subject does not match the bound principal"
	) {
		return "credential_binding_mismatch";
	}
	const detail = error.detail.toLowerCase();
	if (error.status === 429) return "exchange_rate_limited";
	if (detail.includes("enrollment_expired")) return "enrollment_expired";
	if (detail.includes("principal_inactive")) return "principal_inactive";
	if (
		error.status === 409 &&
		error.path === "externalAgentIdentity/issueMcpCredential" &&
		detail.includes(
			"mcp credential issuance is already in progress for this session and resource",
		)
	) {
		return "credential_issuance_in_progress";
	}

	if (
		error.status === 409 &&
		error.path === "externalAgentIdentity/authorizeWorkloadSession" &&
		detail.includes("already consumed")
	) {
		return "workload_assertion_consumed";
	}
	if (detail.includes("has ended and cannot be reopened")) {
		return "session_ended";
	}
	if (
		detail.includes("already bound to a different principal, harness, or model")
	) {
		return "immutable_session_conflict";
	}
	if (detail.includes("external-agent principal not found")) {
		return "principal_not_found";
	}
	if (detail.includes("external-agent principal is")) {
		return "principal_inactive";
	}
	return undefined;
}

export async function handleExternalAgentSessionExchange(
	request: Request,
	env: Pick<CloudflareEnv, "API_SERVICE">,
): Promise<Response> {
	if (request.method !== "POST") {
		return jsonResponse({ error: "Method not allowed" }, 405);
	}
	const authorization = request.headers.get("Authorization")?.trim();
	const subjectToken = authorization?.startsWith("Bearer ")
		? authorization.slice("Bearer ".length).trim()
		: undefined;
	if (!subjectToken || request.headers.has("X-API-Key")) {
		return jsonResponse(
			{
				error:
					"A Bearer identity token (M2M client or workload assertion) is required",
			},
			401,
		);
	}

	const body = await readBoundedRequestBody(request);
	if (body.tooLarge) {
		return jsonResponse({ error: "Request body too large" }, 413);
	}
	let input: unknown;
	try {
		input = JSON.parse(body.text);
	} catch {
		return jsonResponse({ error: "Invalid JSON body" }, 400);
	}
	const parsed = ExternalAgentSessionExchangeInputSchema.safeParse(input);
	if (!parsed.success) {
		return jsonResponse({ error: "Invalid session exchange request" }, 400);
	}

	const baseHeaders = { "X-Service-Binding": "true" };
	try {
		const sessionInput = {
			organizationId: parsed.data.organizationId,
			principalId: parsed.data.principalId,
			externalSessionKey: parsed.data.externalSessionKey,
			harness: parsed.data.harness,
			harnessVersion: parsed.data.harnessVersion,
			modelProvider: parsed.data.modelProvider,
			modelId: parsed.data.modelId,
			modelVersion: parsed.data.modelVersion,
			metadata: parsed.data.metadata,
		};
		const authorizationResult = (await callRpc(
			"externalAgentIdentity/authorizeWorkloadSession",
			{ ...sessionInput, subjectToken, scopes: parsed.data.scopes },
			{
				apiUrl: "https://api",
				fetch: serviceBindingFetch(env.API_SERVICE),
				headers: {
					...baseHeaders,
					"X-Tedix-Caller-Type": EXTERNAL_AGENT_WORKLOAD_EXCHANGE_CALLER,
				},
				timeoutMs: API_TIMEOUT_MS,
			},
		)) as { session: unknown; grantToken: string };
		const session = authorizationResult.session;
		const issueHeaders = {
			...baseHeaders,
			"X-Tedix-Caller-Type": EXTERNAL_AGENT_WORKLOAD_EXCHANGE_CALLER,
			"X-Tedix-External-Agent-Workload-Grant": authorizationResult.grantToken,
		};
		const credential = await callRpc(
			"externalAgentIdentity/issueMcpCredential",
			{
				organizationId: parsed.data.organizationId,
				principalId: parsed.data.principalId,
				sessionId: (session as { id: string }).id,
				scopes: parsed.data.scopes,
				mcpServerUrl: parsed.data.mcpServerUrl,
				clientName: parsed.data.clientName,
			},
			{
				apiUrl: "https://api",
				fetch: serviceBindingFetch(env.API_SERVICE),
				headers: issueHeaders,
				timeoutMs: API_TIMEOUT_MS,
			},
		);
		const output = ExternalAgentSessionExchangeOutputSchema.parse({
			session,
			credential,
		});
		return jsonResponse(output, 201);
	} catch (error) {
		const status = error instanceof RpcCallError ? error.status : 502;
		const code =
			error instanceof RpcCallError
				? sessionExchangeRejectionCode(error)
				: undefined;
		return jsonResponse(
			{
				error:
					(code && REJECTION_MESSAGES[code]) ??
					(status >= 500
						? "Session exchange failed"
						: "Session exchange rejected"),
				...(code ? { code } : {}),
			},
			status,
		);
	}
}

/**
 * Exchange a session bearer for one bound to another Tedix MCP resource, such
 * as Connect. The API verifies the presented bearer, its live credential and
 * the narrowed scopes; the new bearer never outlives the presented one.
 */
export async function handleExternalAgentCredentialAudience(
	request: Request,
	env: Pick<CloudflareEnv, "API_SERVICE">,
): Promise<Response> {
	if (request.method !== "POST") {
		return jsonResponse({ error: "Method not allowed" }, 405);
	}
	const authorization = request.headers.get("Authorization")?.trim();
	const bearer = authorization?.startsWith("Bearer ")
		? authorization.slice("Bearer ".length).trim()
		: undefined;
	const claims = bearer ? decodeTokenUnsafe(bearer) : null;
	const sessionId =
		typeof claims?.sub === "string"
			? claims.sub.match(/^external-agent-session:([0-9a-f-]{36})$/i)?.[1]
			: undefined;
	const act = claims?.act as { sub?: unknown } | undefined;
	const principalId =
		typeof act?.sub === "string"
			? act.sub.match(/^external-agent:([0-9a-f-]{36})$/i)?.[1]
			: undefined;
	if (
		!bearer ||
		claims?.iss !== "tedix:token-exchange" ||
		!sessionId ||
		!principalId ||
		typeof claims.organizationId !== "string"
	) {
		return jsonResponse(
			{ error: "An external-agent session bearer is required" },
			401,
		);
	}
	const body = await readBoundedRequestBody(request);
	if (body.tooLarge) {
		return jsonResponse({ error: "Request body too large" }, 413);
	}
	let input: unknown;
	try {
		input = JSON.parse(body.text);
	} catch {
		return jsonResponse({ error: "Invalid JSON body" }, 400);
	}
	const parsed = ExternalAgentCredentialAudienceInputSchema.safeParse(input);
	if (!parsed.success) {
		return jsonResponse({ error: "Invalid credential request" }, 400);
	}
	const scopes =
		parsed.data.scopes ??
		(typeof claims.scope === "string" ? claims.scope.split(" ") : []);
	try {
		const credential = await callRpc(
			"externalAgentIdentity/issueMcpCredential",
			{
				organizationId: claims.organizationId,
				principalId,
				sessionId,
				scopes,
				mcpServerUrl: parsed.data.mcpServerUrl,
			},
			{
				apiUrl: "https://api",
				fetch: serviceBindingFetch(env.API_SERVICE),
				headers: {
					"X-Service-Binding": "true",
					"X-Tedix-Caller-Type": EXTERNAL_AGENT_WORKLOAD_EXCHANGE_CALLER,
					[EXTERNAL_AGENT_SESSION_BEARER_HEADER]: bearer,
				},
				timeoutMs: API_TIMEOUT_MS,
			},
		);
		return jsonResponse(
			ExternalAgentSessionExchangeOutputSchema.shape.credential.parse(
				credential,
			),
			201,
		);
	} catch (error) {
		const status = error instanceof RpcCallError ? error.status : 502;
		return jsonResponse(
			{
				error:
					status === 429
						? REJECTION_MESSAGES.exchange_rate_limited
						: status >= 500
							? "Credential exchange failed"
							: "Credential exchange rejected",
				...(status === 429 ? { code: "exchange_rate_limited" } : {}),
			},
			status,
		);
	}
}
