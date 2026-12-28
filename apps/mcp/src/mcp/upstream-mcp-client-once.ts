/**
 * One proxied `tools/call` against an upstream MCP server, through the
 * official SDK v2 client.
 *
 * `versionNegotiation: 'auto'` probes `server/discover` and falls back to the
 * 2025 `initialize` handshake; the verdict is remembered per upstream endpoint
 * and fed back as `connect({ prior })`, so a warm call to a 2026-07-28
 * upstream is the single `tools/call` request. First-party modern-only
 * bindings (the tedi runtime, Docs) are seeded with a fixed modern verdict and
 * never probe: a transient or auth-negative discovery must surface on the
 * actual call, never trigger an invalid legacy handshake.
 *
 * `tools/call` is never re-sent by the SDK: input_required auto-fulfilment is
 * off and the explicit tool definition disables its `-32020` list-and-resend.
 * Protocol retries stay explicit here because the upstream did not execute
 * the rejected call: one `HeaderMismatch` retry with
 * the upstream's current schema, and bounded agent-in-the-loop
 * `input_required` rounds resolved by the deterministic elicitation filler.
 */

import {
	type Client,
	ProtocolError,
	SdkError,
	SdkErrorCode,
	SdkHttpError,
	type Tool,
} from "@modelcontextprotocol/client";
import { ResponseTooLargeError } from "@tedix/mcp-shared/bounded-mcp-response";
import { resolveInputRequestsDeterministic } from "@tedix/mcp-shared/elicitation-fill";
import {
	MCP_CLIENT_CAPABILITIES_META_KEY,
	MCP_TASKS_EXTENSION,
	readInputRequiredResult,
} from "@tedix/mcp-shared/protocol";
import {
	type GoogleMcpStage,
	googleMcpStageFromRequestBody,
	googleProviderFailure,
	isGoogleMcp,
} from "./google-provider-error";

import { eraKey, upstreamEras } from "./upstream-era-cache";
import { HEADER_MISMATCH, upstreamFailure } from "./upstream-failure";
import {
	IdentityProbeRejected,
	UpstreamIdentityProbeUnavailable,
	verifyUpstreamIdentity,
} from "./upstream-identity-probe";
import type {
	UpstreamProtocolEra,
	UpstreamToolCall,
	UpstreamToolOutcome,
} from "./upstream-mcp-client";
import {
	connectUpstreamClient,
	logGoogleMcpFailure,
} from "./upstream-transport";

const MAX_INPUT_ROUNDS = 8;

// Tedix resolves elicitation agent-in-the-loop, so a conformant upstream may
// elicit through the proxy (MRTR: a server must not send an inputRequests
// entry the client did not declare). Declared per request on the modern era
// only: a 2025-era session has no input_required vocabulary to answer with.
const MODERN_CLIENT_CAPABILITIES = { elicitation: { form: {} } };

export async function callUpstreamMcpToolOnce(
	call: UpstreamToolCall,
): Promise<UpstreamToolOutcome> {
	let httpFailure:
		| {
				status: number;
				retryAfterMs?: number;
				wwwAuthenticate?: string | null;
				stage?: GoogleMcpStage;
		  }
		| undefined;
	if (isGoogleMcp(call.url)) {
		const { fetcher } = call;
		call = {
			...call,
			fetcher: async (input, init) => {
				const requestStage = googleMcpStageFromRequestBody(init?.body);
				const response = await fetcher(input, init);
				if (response.status >= 400) {
					const header = response.headers.get("Retry-After");
					const delay =
						header === null
							? NaN
							: /^\d+$/.test(header)
								? Number(header) * 1000
								: Date.parse(header) - Date.now();
					httpFailure = {
						status: response.status,
						wwwAuthenticate: response.headers.get("WWW-Authenticate"),
						...(requestStage ? { stage: requestStage } : {}),
						...(Number.isFinite(delay)
							? { retryAfterMs: Math.max(0, delay) }
							: {}),
					};
				}
				return response;
			},
		};
	}
	const key = eraKey(call.url);
	const responseLimit = new AbortController();
	const requestOptions = {
		signal: AbortSignal.any([call.signal, responseLimit.signal]),
		timeout: call.timeoutMs,
	};
	let stage: "connect" | "call" = "connect";
	let client: Client | undefined;
	try {
		client = await connectUpstreamClient(
			call,
			requestOptions,
			key,
			responseLimit,
		);
		const connected = client;
		stage = "call";
		const modern = connected.getProtocolEra() === "modern";
		const era: UpstreamProtocolEra = modern
			? "modern_2026"
			: "legacy_streamable_2025";
		const meta = modern
			? {
					...call.modernMeta,
					[MCP_CLIENT_CAPABILITIES_META_KEY]: call.clientSupportsTasks
						? {
								...MODERN_CLIENT_CAPABILITIES,
								// Declare the Tasks extension toward the upstream only when
								// the downstream caller opted in — a conformant upstream
								// must not emit CreateTaskResult to a caller that cannot
								// poll it.
								extensions: { [MCP_TASKS_EXTENSION]: {} },
							}
						: MODERN_CLIENT_CAPABILITIES,
				}
			: call.legacyMeta;
		let toolDefinition: Tool = {
			name: call.toolName,
			inputSchema: (call.toolInputSchema ?? {
				type: "object",
			}) as Tool["inputSchema"],
		};
		const send = async (extra?: Record<string, unknown>) => {
			if (call.identityProbe)
				await verifyUpstreamIdentity(
					connected,
					call.toolName,
					call.identityProbe,
					requestOptions,
				);
			return connected.callTool(
				{
					name: call.toolName,
					arguments: call.args,
					...extra,
					...(meta && Object.keys(meta).length > 0 ? { _meta: meta } : {}),
				},
				{ ...requestOptions, toolDefinition, allowInputRequired: true },
			) as Promise<Record<string, unknown>>;
		};

		let result: Record<string, unknown>;
		try {
			result = await send();
		} catch (error) {
			// HeaderMismatch: the upstream rejected the call before executing it.
			// Rebuild Mcp-Param-* from its current schema and retry exactly once.
			if (
				!modern ||
				!(error instanceof ProtocolError) ||
				error.code !== HEADER_MISMATCH
			) {
				throw error;
			}
			const denied = await call.reauthorize?.();
			if (denied) return { ok: false, ...denied };
			const listed = await client
				.listTools(undefined, requestOptions)
				.catch(() => undefined);
			const current = listed?.tools.find((tool) => tool.name === call.toolName);
			if (!current?.inputSchema) throw error;
			toolDefinition = {
				name: call.toolName,
				inputSchema: current.inputSchema,
			};
			result = await send();
		}

		// input_required: the upstream halted for caller input and executed
		// nothing. Resolve deterministically and retry echoing inputResponses
		// and the opaque requestState; when the filler declines or a round
		// fails, the caller surfaces the last input_required result.
		let inputRequired = modern ? readInputRequiredResult(result) : null;
		for (
			let round = 0;
			round < MAX_INPUT_ROUNDS && inputRequired?.inputRequests;
			round++
		) {
			const inputResponses = resolveInputRequestsDeterministic(
				inputRequired.inputRequests,
			);
			if (!inputResponses) break;
			const denied = await call.reauthorize?.();
			if (denied) return { ok: false, ...denied };
			try {
				result = await send({
					inputResponses,
					...(inputRequired.requestState !== undefined
						? { requestState: inputRequired.requestState }
						: {}),
				});
			} catch (error) {
				if (
					error instanceof ProtocolError ||
					error instanceof IdentityProbeRejected ||
					error instanceof UpstreamIdentityProbeUnavailable
				)
					throw error;
				break;
			}
			inputRequired = readInputRequiredResult(result);
		}
		responseLimit.signal.throwIfAborted();
		if (isGoogleMcp(call.url) && result.isError) {
			const failure = googleProviderFailure(
				result.structuredContent ?? {
					data: Array.isArray(result.content)
						? result.content.find(
								(part: { type?: string; text?: string }) =>
									part.type === "text",
							)?.text
						: undefined,
				},
				call.readOnly === true,
				{ stage: "call" },
			);
			logGoogleMcpFailure(call.url, call.toolName, failure, "call");
			return {
				ok: false,
				...failure,
				...(failure.providerStatus === 401 && {
					credentialRefused: true as const,
				}),
			};
		}
		return { ok: true, era, result };
	} catch (error) {
		const limitError: unknown = responseLimit.signal.reason;
		if (limitError instanceof ResponseTooLargeError)
			return { ok: false, status: 502, error: limitError.message };
		if (error instanceof IdentityProbeRejected)
			return {
				ok: false,
				status: 403,
				error: "Provider identity could not be verified for this operation",
			};
		if (error instanceof UpstreamIdentityProbeUnavailable)
			return { ok: false, status: 503, error: error.message };
		// A JSON-RPC error answering tools/call says nothing about the era.
		if (stage === "connect" || !(error instanceof ProtocolError)) {
			upstreamEras.delete(key);
		}
		if (
			isGoogleMcp(call.url) &&
			!call.signal.aborted &&
			!(error instanceof SdkError && error.code === SdkErrorCode.RequestTimeout)
		) {
			const failure = googleProviderFailure(
				error instanceof SdkHttpError
					? { status: error.status, data: error.data?.text }
					: error instanceof ProtocolError
						? { code: error.code, data: error.data }
						: httpFailure,
				call.readOnly === true,
				{
					stage: httpFailure?.stage ?? stage,
					wwwAuthenticate: httpFailure?.wwwAuthenticate,
				},
			);
			logGoogleMcpFailure(call.url, call.toolName, failure, stage);
			return {
				ok: false,
				...failure,
				...(failure.providerStatus === 401 && {
					credentialRefused: true as const,
				}),
				retryAfterMs: httpFailure?.retryAfterMs,
			};
		}
		return upstreamFailure(stage, error, call);
	} finally {
		await client?.close().catch(() => {});
	}
}
