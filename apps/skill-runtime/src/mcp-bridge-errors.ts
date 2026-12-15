import { isRecord } from "@tedix/api-contract/utils/is-record";

// Abort guard, not a latency target: some tedi body tools are legitimately
// slow — git-backed artifact_read/write_file (clone the Artifacts repo) and
// run_tedi_turn (runs a full LLM turn; a report-generating judgment turn
// settles in ~30-90s). The per-step `step.do` timeout still bounds the overall
// step; this only catches a genuinely hung outbound call. Kept just under the
// dispatch-shim BRIDGE_CALL_TIMEOUT_MS (240s) so the inner abort fires first.
export const MCP_BRIDGE_TIMEOUT_MS = 180_000;

export class CapabilityNotDeclaredError extends Error {
	readonly code = "CAPABILITY_NOT_DECLARED";
	constructor(namespace: string, method: string) {
		super(
			`CAPABILITY_NOT_DECLARED: ${namespace}.${method} is not declared in the skill's capability manifest`,
		);
	}
}

export class McpCodeModeMethodNotFoundError extends Error {}

/** A 2026-07-28 server rejected the call for missing or wrong `Mcp-Param-*` headers. */
export function isHeaderMismatch(error: unknown): boolean {
	if (!(error instanceof McpUpstreamError) || error.status !== 400)
		return false;
	try {
		const body: unknown = JSON.parse(error.bodyText);
		return isRecord(body) && isRecord(body.error) && body.error.code === -32020;
	} catch {
		return false;
	}
}

export class McpUpstreamError extends Error {
	readonly code = "MCP_UPSTREAM_ERROR";
	readonly status: number;
	readonly bodyText: string;
	constructor(status: number, bodyText: string) {
		super(`MCP upstream returned ${status}: ${bodyText.slice(0, 200)}`);
		this.status = status;
		this.bodyText = bodyText;
	}
}

export class McpUpstreamTimeoutError extends Error {
	readonly code = "MCP_UPSTREAM_TIMEOUT";
	readonly timeoutMs = MCP_BRIDGE_TIMEOUT_MS;
	constructor(namespace: string, method: string, url: string) {
		super(
			`MCP_UPSTREAM_TIMEOUT: ${namespace}.${method} did not return within ${MCP_BRIDGE_TIMEOUT_MS}ms (${url})`,
		);
	}
}

/**
 * A recovery call through the organization's Code Mode aggregate found no
 * binding for the namespace. The sandbox only says `<ns> is not defined`,
 * which hides why the direct route failed first: the namespace names no app
 * in the organization (typically a renamed or removed app), or the mapped app
 * exposed no such tool to this run. Name that cause so a scheduled run's
 * failure is actionable without a log search.
 */
export class McpNamespaceUnavailableError extends Error {
	readonly code = "MCP_NAMESPACE_UNAVAILABLE";
	constructor(message: string, cause: unknown) {
		super(message, { cause });
	}
}

/**
 * A tool that already answered earlier in this run failed with a direct
 * "method not found", and the Code Mode recovery found no namespace either.
 * The app is mounted, so the namespace-unavailable diagnosis would be wrong:
 * report the direct failure, which is the real cause (rate limit, timeout or
 * an expired tool list).
 */
export class McpToolLostMidRunError extends Error {
	readonly code = "MCP_TOOL_LOST_MID_RUN";
	constructor(call: string, directError: unknown) {
		const cause =
			directError instanceof Error ? directError.message : String(directError);
		super(
			`MCP_TOOL_LOST_MID_RUN: ${call} answered earlier in this run, so its app is mounted; this call failed with: ${cause}. The provider likely rate-limited or timed out the call, or the run's tool list expired. Retry the step, and keep one provider call per step.do so a retry repeats only that call.`,
			{ cause: directError },
		);
	}
}

/**
 * The Code Mode sandbox has no `<namespace>` binding: the generated one-call
 * snippet (`await <namespace>.<method>(...)`) failed before calling anything.
 */
export function isCodeModeNamespaceMiss(
	error: unknown,
	codeModeNamespace: string,
) {
	if (!(error instanceof Error)) return false;
	const at = error.message.indexOf(`${codeModeNamespace} is not defined`);
	return at === 0 || (at > 0 && !/[\w$]/.test(error.message[at - 1]!));
}

/**
 * Rewrite a Code Mode `<namespace> is not defined` recovery failure into the
 * cause the bridge already knows; any other error passes through unchanged.
 */
export function explainCodeModeNamespaceMiss(
	error: unknown,
	input: {
		namespace: string;
		codeModeNamespace: string;
		method: string;
		mappedSlug: string | undefined;
		aggregateMcpSlug: string;
		directFailure: "method_not_found" | "connection_missing";
	},
): unknown {
	if (!(error instanceof Error)) return error;
	if (!isCodeModeNamespaceMiss(error, input.codeModeNamespace)) {
		return error;
	}
	const call = `env.MCP.${input.namespace}.${input.method}`;
	const gateway = `the organization gateway "${input.aggregateMcpSlug}" has no "${input.codeModeNamespace}" namespace either`;
	if (input.directFailure === "connection_missing") {
		return new McpNamespaceUnavailableError(
			`MCP_NAMESPACE_UNAVAILABLE: ${call} failed because app "${input.mappedSlug ?? input.namespace}" has no connection credential for this run, and ${gateway}. Connect the provider for the organization, then rerun. (${error.message})`,
			error,
		);
	}
	if (!input.mappedSlug) {
		return new McpNamespaceUnavailableError(
			`MCP_NAMESPACE_UNAVAILABLE: ${call} names no app in this organization, and ${gateway}. The app was probably renamed or removed; find its current namespace with discover.search and update the skill's capabilities.mcp and calls. (${error.message})`,
			error,
		);
	}
	return new McpNamespaceUnavailableError(
		`MCP_NAMESPACE_UNAVAILABLE: app "${input.mappedSlug}" exposes no "${input.method}" tool to this run, and ${gateway}. Check the tool name with discover.search, and that the app's tools and connection are enabled for the organization. (${error.message})`,
		error,
	);
}

export function isToolNotFoundError(error: unknown, toolName: string): boolean {
	if (!(error instanceof Error)) return false;
	const message = error.message.toLowerCase();
	return (
		message.includes("tool") &&
		message.includes(toolName.toLowerCase()) &&
		message.includes("not found")
	);
}

/**
 * JSON-RPC "method not found" (-32601). A code-mode app exposes only a `code`
 * tool, so a bare `tools/call <method>` returns this generic error (no tool name
 * in the message — distinct from `isToolNotFoundError`). Triggers the Code Mode
 * recovery below.
 */
export function isMethodNotFoundError(error: unknown): boolean {
	if (!(error instanceof Error)) return false;
	const m = error.message.toLowerCase();
	return m.includes("-32601") || m.includes("method not found");
}
