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

export function detectWafProvider(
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
