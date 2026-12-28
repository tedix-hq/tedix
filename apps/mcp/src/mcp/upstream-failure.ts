import {
	ProtocolError,
	SdkError,
	SdkErrorCode,
	SdkHttpError,
	UnsupportedProtocolVersionError,
} from "@modelcontextprotocol/client";
import type { UpstreamToolOutcome } from "./upstream-mcp-client";
import type { UpstreamCallTarget } from "./upstream-transport";

export const HEADER_MISMATCH = -32_020;

export function upstreamFailure(
	stage: "connect" | "call",
	error: unknown,
	call: UpstreamCallTarget & { timeoutMs: number },
): UpstreamToolOutcome & { ok: false } {
	if (
		call.signal.aborted ||
		(error instanceof Error && error.name === "AbortError") ||
		(error instanceof SdkError && error.code === SdkErrorCode.RequestTimeout)
	) {
		return {
			ok: false,
			status: 408,
			error: `Upstream MCP server timed out after ${call.timeoutMs}ms`,
		};
	}
	if (error instanceof UnsupportedProtocolVersionError) {
		return {
			ok: false,
			status: 502,
			error: `Upstream MCP server offers no supported protocol revision: ${error.message}`,
		};
	}
	if (error instanceof SdkHttpError) {
		const text = error.data?.text;
		const detail = typeof text === "string" ? text.slice(0, 500) : "";
		return {
			ok: false,
			status: error.status,
			...(error.status === 401 && { credentialRefused: true as const }),
			error:
				stage === "connect"
					? `Upstream MCP handshake returned ${error.status}: ${detail || error.message}`
					: `Upstream MCP server returned ${error.status}: ${detail || error.message}`,
		};
	}
	if (error instanceof ProtocolError) {
		return {
			ok: false,
			// An unresolved HeaderMismatch is the upstream's 400, not a relay fault.
			status: error.code === HEADER_MISMATCH ? 400 : 502,
			error:
				stage === "connect"
					? `Upstream MCP handshake failed: ${error.message}`
					: error.message || "Upstream MCP server returned an error",
		};
	}
	const message = error instanceof Error ? error.message : String(error);
	return { ok: false, status: 502, error: `MCP proxy failed: ${message}` };
}
