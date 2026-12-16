import type { Client } from "@modelcontextprotocol/client";
import { ProtocolError } from "@modelcontextprotocol/client";
import { ResponseTooLargeError } from "@tedix/mcp-shared/bounded-mcp-response";
import {
	MCP_CLIENT_CAPABILITIES_META_KEY,
	MCP_TASKS_EXTENSION,
} from "@tedix/mcp-shared/protocol";
import * as z from "zod";
import { eraKey, upstreamEras } from "./upstream-era-cache";
import { upstreamFailure } from "./upstream-failure";
import type { UpstreamProtocolEra } from "./upstream-mcp-client";
import { connectUpstreamClient } from "./upstream-transport";

// =============================================================================
// UPSTREAM MCP TASKS
// A `tools/call` may answer with CreateTaskResult instead of a result. The
// caller polls the gateway's task id; each poll is proxied to the upstream
// under a freshly re-resolved credential (see ./upstream-task).
// =============================================================================

export interface UpstreamTaskCall {
	url: string;
	fetcher: typeof globalThis.fetch;
	headers: Record<string, string>;
	/** First-party binding that always serves the modern revision. */
	modernOnly: boolean;
	signal: AbortSignal;
	timeoutMs: number;
}

export type UpstreamTaskMethod = "tasks/get" | "tasks/update" | "tasks/cancel";

export type UpstreamTaskOutcome =
	| {
			ok: true;
			era: UpstreamProtocolEra;
			/** Raw task result; dialects are mapped by the caller. */
			result: Record<string, unknown>;
	  }
	| {
			ok: false;
			status: number;
			error: string;
			/** Upstream JSON-RPC error code, when one was returned. */
			errorCode?: number;
			errorData?: unknown;
	  };

// Task state arrives in more than one dialect (the 2025-11-25 wire vocabulary
// and the Tedix tasks/get envelope), so accept any object and map fields at
// the caller.
const LOOSE_RESULT_SCHEMA = z.looseObject({});

/**
 * One proxied `tasks/get|update|cancel` against an upstream MCP server, on a
 * freshly negotiated connection through the same era machinery as
 * `tools/call`. The Tasks extension is declared in client capabilities so the
 * upstream treats the poll as task-aware.
 */
export async function callUpstreamMcpTask(
	call: UpstreamTaskCall,
	method: UpstreamTaskMethod,
	params: Record<string, unknown>,
): Promise<UpstreamTaskOutcome> {
	const key = eraKey(call.url);
	const responseLimit = new AbortController();
	const requestOptions = {
		signal: AbortSignal.any([call.signal, responseLimit.signal]),
		timeout: call.timeoutMs,
	};
	let client: Client | undefined;
	try {
		client = await connectUpstreamClient(
			call,
			requestOptions,
			key,
			responseLimit,
		);
		const era: UpstreamProtocolEra =
			client.getProtocolEra() === "modern"
				? "modern_2026"
				: "legacy_streamable_2025";
		const existingMeta =
			params._meta && typeof params._meta === "object"
				? (params._meta as Record<string, unknown>)
				: {};
		const result = (await client.request(
			{
				method,
				params: {
					...params,
					_meta: {
						...existingMeta,
						[MCP_CLIENT_CAPABILITIES_META_KEY]: {
							extensions: { [MCP_TASKS_EXTENSION]: {} },
						},
					},
				},
			},
			LOOSE_RESULT_SCHEMA,
			requestOptions,
		)) as Record<string, unknown>;
		responseLimit.signal.throwIfAborted();
		return { ok: true, era, result };
	} catch (error) {
		const limitError: unknown = responseLimit.signal.reason;
		if (limitError instanceof ResponseTooLargeError)
			return { ok: false, status: 502, error: limitError.message };
		// A JSON-RPC error answering tasks/* says nothing about the era.
		if (!(error instanceof ProtocolError)) upstreamEras.delete(key);
		if (error instanceof ProtocolError) {
			return {
				ok: false,
				status: 502,
				error: error.message || "Upstream MCP task request failed",
				errorCode: error.code,
				errorData: error.data,
			};
		}
		const failure = upstreamFailure("call", error, call);
		return { ok: false, status: failure.status, error: failure.error };
	} finally {
		await client?.close().catch(() => {});
	}
}
