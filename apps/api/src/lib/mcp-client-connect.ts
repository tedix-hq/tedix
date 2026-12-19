/**
 * MCP client session and connect policy.
 *
 * Builds the SDK client over the caller's fetch (static headers, sticky-session
 * cookie jar, 401/403 challenge capture with WAF fingerprinting), remembers
 * each upstream's protocol era between tool calls, and classifies connect
 * failures. The SDK is imported lazily (through `./mcp-client-sdk`): several
 * importers are reachable from `worker-app`, and the Worker's startup CPU
 * budget is 1s.
 */

import type {
	Client,
	PriorDiscovery,
	StandardSchemaV1,
} from "@modelcontextprotocol/client";
import { boundMcpResponse } from "@tedix/mcp-shared/bounded-mcp-response";
import { MCP_MODERN_PROTOCOL_VERSION } from "@tedix/mcp-shared/protocol";

export type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

export type ServiceBindingFetcher = {
	fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
};

export const defaultFetch: FetchFn = (url, init) => fetch(url, init);

// =============================================================================
// Errors
// =============================================================================

/**
 * A 2026-07-28 `resultType: "input_required"` tools/call outcome: the server
 * halted for caller input (e.g. Tedix's destructive-tool approval gate) and
 * did NOT execute the tool. Thrown instead of returning a success-shaped
 * result; `inputRequests`/`requestState` carry the retry envelope.
 */
export class InputRequiredError extends Error {
	constructor(
		public toolName: string,
		public inputRequests?: Record<string, unknown>,
		public requestState?: string,
	) {
		super(
			`Tool "${toolName}" returned resultType "input_required": it requires caller-provided input (e.g. an approval) and was NOT executed. Retry echoing inputResponses + requestState to resolve it.`,
		);
		this.name = "InputRequiredError";
	}
}

/**
 * The server (or a WAF in front of it) refused the request: an HTTP 401/403, or
 * a JSON-RPC error that says the caller is unauthenticated.
 */
export class AuthRequiredError extends Error {
	constructor(
		message: string,
		/** The RFC 9728 `resource_metadata` URL from the `WWW-Authenticate` challenge. */
		public authUrl?: string,
		public wafProvider?: string,
	) {
		super(message);
		this.name = "AuthRequiredError";
	}

	get isWafBlock(): boolean {
		return !!this.wafProvider;
	}
}

/**
 * A local precondition failed before any request was sent (for example, a
 * catalog scan with nothing configured to scan). The server was never probed,
 * so this says nothing about the server or its protocol version.
 */
export class McpScanPreconditionError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "McpScanPreconditionError";
	}
}

export function findScanPrecondition(
	error: unknown,
): McpScanPreconditionError | undefined {
	for (let depth = 0; depth < 5 && error instanceof Error; depth++) {
		if (error instanceof McpScanPreconditionError) return error;
		error = error.cause;
	}
	return undefined;
}

function detectWafProvider(
	server: string,
	body: string,
	status: number,
): string | undefined {
	if (status !== 403) return undefined;
	if (server.includes("cloudfront")) return "CloudFront";
	if (server.includes("cloudflare")) return "Cloudflare";
	if (server.includes("akamai") || body.includes("Akamai")) return "Akamai";
	if (server.includes("varnish")) return "Varnish";
	if (body.includes("Access Denied") && !server) return "WAF";
	return undefined;
}

// =============================================================================
// SDK session
// =============================================================================

export type McpSdk = typeof import("./mcp-client-sdk");

let mcpSdk: Promise<McpSdk> | undefined;

/** Loaded on first use; see `./mcp-client-sdk` for why it is a named subset. */
function loadMcpSdk(): Promise<McpSdk> {
	mcpSdk ??= import("./mcp-client-sdk");
	return mcpSdk;
}

const SCANNER_CLIENT_NAME = "tedix-mcp-scanner";
const SCANNER_USER_AGENT = "tedix-mcp-scanner/1.0";

/** Tedix-owned MCP servers must speak the current sessionless revision. */
function requiresModernProtocol(endpoint: string): boolean {
	const hostname = new URL(endpoint).hostname.toLowerCase();
	return hostname === "tedix.dev" || hostname.endsWith(".tedix.dev");
}

function getSetCookieHeaders(headers: Headers): string[] {
	const withGetSetCookie = headers as Headers & {
		getSetCookie?: () => string[];
	};
	const explicit = withGetSetCookie.getSetCookie?.();
	if (explicit && explicit.length > 0) return explicit;

	const combined = headers.get("Set-Cookie");
	if (!combined) return [];

	return combined
		.split(/,(?=\s*[^;,]+=)/)
		.map((value) => value.trim())
		.filter(Boolean);
}

export interface McpSession {
	sdk: McpSdk;
	client: Client;
	connect(options: {
		timeout: number;
		signal?: AbortSignal;
		prior?: PriorDiscovery;
	}): Promise<void>;
	/** Run one request, surfacing an auth refusal as {@link AuthRequiredError}. */
	run<T>(operation: () => Promise<T>): Promise<T>;
	terminate(): Promise<void>;
	close(): Promise<void>;
}

interface McpSessionOptions {
	fetchFn: FetchFn;
	signal?: AbortSignal;
	headers?: Record<string, string>;
	clientName?: string;
	clientCapabilities?: Record<string, unknown>;
}

/**
 * Build an SDK client over the caller's fetch. The transport's fetch is the one
 * seam for Tedix policy: static headers, the sticky-session cookie jar, and
 * recording 401/403 challenges (with WAF fingerprinting) before the SDK turns
 * them into its own typed errors.
 */
export async function createMcpSession(
	endpoint: string,
	options: McpSessionOptions,
): Promise<McpSession> {
	const sdk = await loadMcpSdk();
	const pinned = requiresModernProtocol(endpoint);
	const cookies = new Map<string, string>();
	let challenge: AuthRequiredError | undefined;

	const client = new sdk.Client(
		{ name: options.clientName ?? SCANNER_CLIENT_NAME, version: "1.0.0" },
		{
			capabilities: options.clientCapabilities ?? {},
			versionNegotiation: {
				mode: pinned ? { pin: MCP_MODERN_PROTOCOL_VERSION } : "auto",
			},
			// input_required is reported to the caller, never fulfilled here.
			inputRequired: { autoFulfill: false },
		},
	);

	const transport = new sdk.StreamableHTTPClientTransport(new URL(endpoint), {
		fetch: async (input, init) => {
			// One-shot calls never hold the standalone SSE listen stream open;
			// 405 is the spec's "no stream offered" answer.
			if (init?.method === "GET") return new Response(null, { status: 405 });

			const headers = new Headers(init?.headers);
			headers.set("User-Agent", SCANNER_USER_AGENT);
			for (const [name, value] of Object.entries(options.headers ?? {}))
				headers.set(name, value);
			if (cookies.size > 0)
				headers.set(
					"Cookie",
					Array.from(cookies, ([name, value]) => `${name}=${value}`).join("; "),
				);

			const { signal } = options;
			const fetchSignal =
				signal && init?.signal
					? AbortSignal.any([signal, init.signal])
					: (signal ?? init?.signal);
			fetchSignal?.throwIfAborted();
			const response = await boundMcpResponse(
				await options.fetchFn(String(input), {
					...init,
					headers,
					signal: fetchSignal,
				}),
			);

			for (const header of getSetCookieHeaders(response.headers)) {
				const [pair] = header.split(";");
				const separatorIndex = pair?.indexOf("=") ?? -1;
				if (!pair || separatorIndex <= 0) continue;
				const name = pair.slice(0, separatorIndex).trim();
				if (name) cookies.set(name, pair.slice(separatorIndex + 1).trim());
			}

			if (response.status === 401 || response.status === 403) {
				const server = (response.headers.get("Server") ?? "").toLowerCase();
				const body = await response
					.clone()
					.text()
					.catch(() => "");
				const wafProvider = detectWafProvider(server, body, response.status);
				challenge = new AuthRequiredError(
					wafProvider ? `Blocked by ${wafProvider}` : "Authentication required",
					sdk.extractWWWAuthenticateParams(response).resourceMetadataUrl?.href,
					wafProvider,
				);
			}
			return response;
		},
	});

	const run = async <T>(operation: () => Promise<T>): Promise<T> => {
		challenge = undefined;
		try {
			return await operation();
		} catch (error) {
			if (challenge) throw challenge;
			if (
				error instanceof sdk.ProtocolError &&
				(error.code === -32001 ||
					/unauthorized|authentication/i.test(error.message))
			)
				throw new AuthRequiredError(error.message);
			throw error;
		}
	};

	return {
		sdk,
		client,
		connect: ({ timeout, signal, prior }) =>
			run(async () => {
				try {
					await client.connect(transport, {
						timeout,
						signal,
						...(prior ? { prior } : {}),
					});
				} catch (error) {
					const precondition = findScanPrecondition(error);
					if (precondition) throw precondition;
					if (!pinned || challenge || isTimeout(sdk, error)) throw error;
					throw new Error(
						`Unsupported MCP server: server/discover must advertise ${MCP_MODERN_PROTOCOL_VERSION} (${errorMessage(sdk, error)})`,
					);
				}
			}),
		run,
		terminate: () => transport.terminateSession().catch(() => {}),
		close: () => client.close().catch(() => {}),
	};
}

export function isTimeout(sdk: McpSdk, error: unknown): boolean {
	if (error instanceof sdk.SdkError)
		return error.code === sdk.SdkErrorCode.RequestTimeout;
	return error instanceof Error && error.name === "AbortError";
}

export function errorMessage(sdk: McpSdk, error: unknown): string {
	if (error instanceof sdk.SdkHttpError)
		return `HTTP ${error.status}: ${error.message}`;
	if (isTimeout(sdk, error))
		return `MCP request timeout: ${error instanceof Error ? error.message : String(error)}`;
	return error instanceof Error ? error.message : String(error);
}

/** A result schema that accepts any JSON-RPC result object as sent. */
export const RESULT_OBJECT: StandardSchemaV1<
	unknown,
	Record<string, unknown>
> = {
	"~standard": {
		version: 1,
		vendor: "tedix",
		validate: (value) =>
			value && typeof value === "object" && !Array.isArray(value)
				? { value: value as Record<string, unknown> }
				: { issues: [{ message: "Expected a JSON-RPC result object" }] },
	},
};

// =============================================================================
// Protocol era memory (tool calls)
// =============================================================================

// A remembered era verdict lets a warm tool call skip the `server/discover`
// probe (modern) or go straight to `initialize` (legacy). Keyed by endpoint AND
// the caller's header identity, since a discover result is only reusable within
// one authorization context. Only verdicts from a successful connect are
// stored; a failed call evicts, so the next call re-probes.
const ERA_TTL_MS = 10 * 60_000;
const MAX_ERA_ENTRIES = 256;
const eras = new Map<string, { prior: PriorDiscovery; expiresAt: number }>();

/** Test-only: forget every remembered upstream protocol era. */
/** @internal */
export function resetMcpEraCache(): void {
	eras.clear();
}

export function forgetEra(key: string): void {
	eras.delete(key);
}

export async function eraKey(
	endpoint: string,
	headers: Record<string, string> | undefined,
): Promise<string> {
	const identity = JSON.stringify([
		endpoint,
		Object.entries(headers ?? {})
			.map(([name, value]): [string, string] => [name.toLowerCase(), value])
			.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
	]);
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(identity),
	);
	return Array.from(new Uint8Array(digest), (byte) =>
		byte.toString(16).padStart(2, "0"),
	).join("");
}

export function rememberedEra(key: string): PriorDiscovery | undefined {
	const entry = eras.get(key);
	if (!entry) return undefined;
	if (entry.expiresAt > Date.now()) return entry.prior;
	eras.delete(key);
	return undefined;
}

export function rememberEra(key: string, client: Client): void {
	const era = client.getProtocolEra();
	const discover = client.getDiscoverResult();
	const prior: PriorDiscovery | undefined =
		era === "legacy"
			? { kind: "legacy" }
			: era === "modern" && discover
				? { kind: "modern", discover }
				: undefined;
	if (!prior) return;
	eras.delete(key);
	if (eras.size >= MAX_ERA_ENTRIES) {
		const oldest = eras.keys().next().value;
		if (oldest !== undefined) eras.delete(oldest);
	}
	eras.set(key, { prior, expiresAt: Date.now() + ERA_TTL_MS });
}

export function classifyConnectFailure(
	sdk: McpSdk | undefined,
	error: unknown,
) {
	const message = sdk
		? errorMessage(sdk, error)
		: error instanceof Error
			? error.message
			: String(error);
	let errorCode = "UNKNOWN";
	if (
		(sdk && isTimeout(sdk, error)) ||
		message.includes("timeout") ||
		message.includes("aborted")
	) {
		errorCode = "TIMEOUT";
	} else if (message.includes("ENOTFOUND") || message.includes("DNS")) {
		errorCode = "DNS";
	} else if (message.includes("certificate") || message.includes("SSL")) {
		errorCode = "TLS";
	} else if (message.includes("ECONNREFUSED") || message.includes("refused")) {
		errorCode = "CONNECTION_REFUSED";
	} else if (message.includes("403") || message.includes("blocked")) {
		errorCode = "BLOCKED";
	}
	return { message, errorCode };
}
