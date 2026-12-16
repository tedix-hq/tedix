import {
	Client,
	SdkError,
	SdkErrorCode,
	type DiscoverResult,
	type PriorDiscovery,
	StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { boundMcpResponse } from "@tedix/mcp-shared/bounded-mcp-response";
import { MCP_MODERN_PROTOCOL_VERSION } from "@tedix/mcp-shared/protocol";
import { createMcpLogger } from "../log";
import {
	type GoogleMcpStage,
	type googleProviderFailure,
} from "./google-provider-error";
import { rememberedEra, rememberEra } from "./upstream-era-cache";

const CLIENT_INFO = { name: "tedix-mcp-proxy", version: "1.0.0" };
const MAX_TOOL_LIST_PAGES = 20;

export const FIRST_PARTY_MODERN: PriorDiscovery = {
	kind: "modern",
	discover: {
		supportedVersions: [MCP_MODERN_PROTOCOL_VERSION],
		capabilities: { tools: {} },
	} as DiscoverResult,
};

const googleMcpLog = createMcpLogger("mcp.upstream.google");

export function logGoogleMcpFailure(
	url: string,
	toolName: string,
	failure: ReturnType<typeof googleProviderFailure>,
	fallbackStage: GoogleMcpStage,
): void {
	let serverHost: string | undefined;
	try {
		serverHost = new URL(url).hostname;
	} catch {
		serverHost = undefined;
	}
	const reason = failure.providerReason ?? failure.providerCode;
	googleMcpLog.warn("Google MCP request failed", {
		event: "google_mcp.request_failed",
		...(serverHost ? { serverHost } : {}),
		toolName,
		step: failure.providerStage ?? fallbackStage,
		...(failure.providerStatus !== undefined
			? { status: failure.providerStatus }
			: {}),
		...(reason ? { reason } : {}),
		outcome:
			failure.providerStatus === 401 || failure.providerStatus === 403
				? "denied"
				: failure.retrySafe
					? "unavailable"
					: "invalid",
	});
}

// Protocol-owned headers are the transport's; a config-declared value must
// never smuggle a session or a modern header onto the other era.
function callerHeaders(headers: Record<string, string>): Headers {
	const out = new Headers();
	// Headers iteration yields lower-cased names.
	for (const [name, value] of new Headers(headers)) {
		if (
			name !== "mcp-protocol-version" &&
			name !== "mcp-method" &&
			name !== "mcp-name" &&
			name !== "mcp-session-id" &&
			!name.startsWith("mcp-param-")
		) {
			out.append(name, value);
		}
	}
	return out;
}

function responseCookies(headers: Headers): string | undefined {
	const values =
		(headers as Headers & { getSetCookie?: () => string[] }).getSetCookie?.() ??
		(headers.get("set-cookie") ? [headers.get("set-cookie") as string] : []);
	const cookies = values
		.map((value) => value.split(";", 1)[0]?.trim())
		.filter((value): value is string => Boolean(value));
	return cookies.length > 0 ? cookies.join("; ") : undefined;
}

export function newClient(): Client {
	return new Client(CLIENT_INFO, {
		versionNegotiation: { mode: "auto" },
		inputRequired: { autoFulfill: false },
		listMaxPages: MAX_TOOL_LIST_PAGES,
	});
}

/** The transport-only slice shared by tools/call and tasks/* calls. */
export interface UpstreamCallTarget {
	url: string;
	fetcher: typeof globalThis.fetch;
	headers: Record<string, string>;
	signal: AbortSignal;
}

export function upstreamTransport(
	call: UpstreamCallTarget,
	responseLimit: AbortController,
): StreamableHTTPClientTransport {
	// A 2025-era upstream may pin its session to a backend with a cookie.
	let cookie: string | undefined;
	// Call the fetcher unbound: invoked as `call.fetcher(...)`, workerd's
	// native fetch sees `call` as `this` and throws "Illegal invocation".
	const { fetcher } = call;
	return new StreamableHTTPClientTransport(new URL(call.url), {
		requestInit: { headers: callerHeaders(call.headers) },
		fetch: async (input, init) => {
			// One call never listens for server-initiated messages; answer the
			// standalone SSE GET the 2025 handshake opens locally.
			if (init?.method === "GET") return new Response(null, { status: 405 });
			const headers = new Headers(init?.headers);
			if (cookie && !headers.has("cookie")) headers.set("Cookie", cookie);
			const response = await fetcher(String(input), {
				...init,
				headers,
				signal: init?.signal
					? AbortSignal.any([init.signal, call.signal])
					: call.signal,
			});
			cookie = responseCookies(response.headers) ?? cookie;
			// The SDK may consume SSE in the background or swallow HTTP error
			// body read failures. Abort its pending request in either case.
			return boundMcpResponse(response, (error) => responseLimit.abort(error));
		},
	});
}

/**
 * The `auto` probe failed with a 5xx or a network error (connection reset or
 * closed). The SDK reports both as `EraNegotiationFailed`; a 401/403 probe
 * answer carries an HTTP auth code instead and a timeout `RequestTimeout`.
 */
export function isProbeOutage(error: unknown): boolean {
	return (
		error instanceof SdkError &&
		error.code === SdkErrorCode.EraNegotiationFailed
	);
}

/**
 * Open one negotiated client connection to an upstream. Uses the remembered
 * era (or the first-party modern seed) when present; many 2025-era servers
 * answer the unknown `server/discover` probe with a 5xx or drop the
 * connection, so that probe outage runs the plain initialize handshake once
 * on a fresh connection. 401/403 on the probe stays an auth failure. Only
 * verdicts from a successful connect are remembered.
 */
export async function connectUpstreamClient(
	call: UpstreamCallTarget & { modernOnly: boolean },
	requestOptions: { signal: AbortSignal; timeout: number },
	key: string,
	responseLimit: AbortController,
): Promise<Client> {
	const prior = call.modernOnly ? FIRST_PARTY_MODERN : rememberedEra(key);
	let client = newClient();
	try {
		await client.connect(upstreamTransport(call, responseLimit), {
			...requestOptions,
			...(prior ? { prior } : {}),
		});
	} catch (error) {
		if (prior || requestOptions.signal.aborted || !isProbeOutage(error))
			throw error;
		await client.close().catch(() => {});
		client = newClient();
		await client.connect(upstreamTransport(call, responseLimit), {
			...requestOptions,
			prior: { kind: "legacy" },
		});
	}
	if (!call.modernOnly) rememberEra(key, client);
	return client;
}
