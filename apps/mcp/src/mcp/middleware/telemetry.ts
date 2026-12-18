/**
 * `tools/call` telemetry — wraps a tool's callback at registration time.
 *
 * Single source of truth for `tool_call` MCP events. Wraps every `tools/call`
 * dispatch, regardless of whether the underlying tool is D1-driven (the
 * common case via ToolHandler), bootstrap (get_info), aggregated proxy, or
 * Code Mode's `code` tool wrapper.
 *
 * Replaces the per-call-site `trackMcpEvent` / `emitMcpAuditEvent` invocations
 * that previously lived inside executeTool() and tool-registration.ts. Those
 * call sites have been removed — `wrapToolCallTelemetry` is now the only
 * emitter of `tool_call` events.
 *
 * Code Mode's `code_exec` events stay in `codemode.ts` (different semantics —
 * one outer code execution, N inner per-tool RPCs). Resource-read and
 * prompt-get telemetry remain in their existing call sites for now (different
 * event types; future migrations will fold them in once the pattern is
 * proven for tools/call).
 */

import { readFieldSelectionMetrics } from "../field-selection";
import type { ServerContext as McpCtx } from "@modelcontextprotocol/server";
import { tracing } from "@tedix/worker-kit/tracing";
import { countToolCall } from "../../tool-call-counts";
import { createMcpLogger } from "../../log";
import { requestPhaseTimings, SLOW_TOOL_CALL_MS } from "../phase-timings";
import { runWithTelemetrySpan } from "@tedix/worker-kit/telemetry";
import type { ServerContext } from "../server-context";
import { toolRiskAuditMetadata } from "../tool-risk-policy";
import { resolveMultiOrgToolTarget } from "../multi-org-tool-target";
import {
	buildCallerTelemetryFields,
	emitMcpAuditEvent,
	getJsonSize,
	type McpEvent,
	normalizeMcpErrorCode,
	trackMcpEvent,
	truncateErrorMessage,
} from "../utils/analytics";
import {
	capturePayloadRecord,
	payloadCaptureActive,
	redactAndTruncate,
} from "../utils/payload-capture";

const log = createMcpLogger("mcp.tool_call");

/**
 * Tools that hold the call open on purpose: `wait_work_item` (and its retired
 * plural alias) long-polls `workItems/wait` for up to 25 s. Such a call is slow
 * only when the gateway was slow before it, or the wait overran its window.
 */
const LONG_POLL_TOOL_WINDOW_MS: Record<string, number> = {
	wait_work_item: 25_000,
	wait_work_items: 25_000,
};

/** Registered names may carry a `<namespace>__` prefix, e.g. `tedix__wait_work_item`. */
function longPollWindowMs(toolName: string): number | undefined {
	const separator = toolName.lastIndexOf("__");
	return LONG_POLL_TOOL_WINDOW_MS[
		separator === -1 ? toolName : toolName.slice(separator + 2)
	];
}

/**
 * Name where a slow call spent its time: production keeps these timings only in
 * the response `_meta`, which nothing records. `beforeToolMs` is the gateway time
 * before the callback began; the steps are the gateway lookups inside it.
 */
function logSlowToolCall(
	serverCtx: ServerContext,
	toolName: string,
	durationMs: number,
	beforeToolMs: number,
) {
	const windowMs = longPollWindowMs(toolName);
	const slow =
		windowMs === undefined
			? durationMs >= SLOW_TOOL_CALL_MS
			: beforeToolMs >= SLOW_TOOL_CALL_MS ||
				durationMs >= windowMs + SLOW_TOOL_CALL_MS;
	if (!slow) return;
	log.warn("Slow tool call", {
		event: "tool_call.slow",
		toolName,
		traceId: serverCtx.traceId,
		durationMs,
		beforeToolMs: Math.round(beforeToolMs),
		...requestPhaseTimings(serverCtx.ctx).slowReport(),
	});
}

/**
 * Extract a numeric `tokensUsed` off an unknown tool result. AI-powered tool
 * handlers attach it (see apps/mcp handler usage path); other tools omit it.
 * Populates AE double5 for `tool_call` events so per-app token/cost stops being
 * structurally blank.
 */
export function readTokensUsed(result: unknown): number | undefined {
	if (!result || typeof result !== "object") return undefined;
	const envelope = result as {
		tokensUsed?: unknown;
		structuredContent?: unknown;
	};
	if (
		typeof envelope.tokensUsed === "number" &&
		Number.isFinite(envelope.tokensUsed) &&
		envelope.tokensUsed >= 0
	) {
		return envelope.tokensUsed;
	}
	const sc =
		envelope.structuredContent && typeof envelope.structuredContent === "object"
			? (envelope.structuredContent as Record<string, unknown>)
			: null;
	if (!sc) return undefined;
	const direct = sc.tokensUsed;
	if (typeof direct === "number" && Number.isFinite(direct) && direct >= 0) {
		return direct;
	}
	const usage =
		sc.usage && typeof sc.usage === "object"
			? (sc.usage as Record<string, unknown>)
			: null;
	const total = usage?.totalTokens ?? usage?.total_tokens;
	return typeof total === "number" && Number.isFinite(total) && total >= 0
		? total
		: undefined;
}

/** The tool callback shape registered via `server.registerTool()` in this codebase. */
export type ToolCallback = (
	args: Record<string, unknown>,
	ctx: McpCtx,
) => Promise<unknown>;

/**
 * Wrap a tool's callback with `tool_call` telemetry.
 *
 * Returns a new callback that records timing/success/payload telemetry
 * around the original `cb`, then delegates to it. Call at tool-registration
 * time in place of the raw callback.
 */
export function wrapToolCallTelemetry(
	toolName: string,
	serverCtx: ServerContext,
	cb: ToolCallback,
	tool?: Pick<import("../server-context").AppTool, "meta"> &
		Partial<Pick<import("../server-context").AppTool, "config" | "toolId">>,
): ToolCallback {
	return async (args, extra) => {
		// A call the pre-tool deadline refused was answered unavailable; work
		// that outlived it must not run the tool a retry will run.
		if (!requestPhaseTimings(serverCtx.ctx).reachTool())
			throw new Error("The call was refused before its tool started");
		countToolCall(serverCtx.env, serverCtx.ctx, tool?.toolId ?? toolName);
		const startTime = Date.now();
		const beforeToolMs =
			performance.now() - requestPhaseTimings(serverCtx.ctx).startedAt;
		const callerFields = buildCallerTelemetryFields(
			serverCtx.callerIdentity,
			serverCtx.personalAgentSession,
		);
		const riskMetadata = tool ? toolRiskAuditMetadata(tool) : undefined;
		let selectedOrganizationId: string | undefined;
		if (tool?.toolId) {
			try {
				selectedOrganizationId = resolveMultiOrgToolTarget(serverCtx, {
					toolId: tool.toolId,
					config: tool.config,
				})?.organizationId;
			} catch {
				// Execution repeats the target check inside the telemetry envelope.
			}
		}
		const baseEvent: Partial<McpEvent> = {
			timestamp: new Date().toISOString(),
			eventType: "tool_call",
			appId: serverCtx.appId,
			appSlug: serverCtx.appSlug,
			organizationId: selectedOrganizationId ?? serverCtx.app?.organizationId,
			toolName,
			toolInputSize: getJsonSize(args),
			...callerFields,
			traceId: serverCtx.traceId,
			metadata:
				callerFields.metadata || riskMetadata
					? { ...callerFields.metadata, ...riskMetadata }
					: undefined,
		};

		const waitUntil = serverCtx.ctx.waitUntil.bind(serverCtx.ctx);
		const capturePayloads = (
			serverCtx.appMetadata?.mcpConfig as
				| { capturePayloads?: boolean }
				| null
				| undefined
		)?.capturePayloads;

		try {
			const result = await runWithTelemetrySpan(
				(callback) => tracing.enterSpan("tedix.mcp.tool_call", callback),
				async (span) => {
					span.setAttribute("tedix.trace_id", serverCtx.traceId);
					span.setAttribute("tedix.app_id", serverCtx.appId);
					span.setAttribute("tedix.event_type", "tool_call");
					try {
						const value = await cb(args, extra);
						const callResult = value as { isError?: boolean } | null;
						span.setAttribute(
							"tedix.outcome",
							callResult?.isError ? "error" : "success",
						);
						return value;
					} catch (error) {
						span.setAttribute("tedix.outcome", "error");
						throw error;
					}
				},
			);
			// MCP convention: handler errors surface as { isError: true, content }
			// rather than a thrown exception (the SDK protocol layer catches
			// thrown errors before we see them). Treat isError results as failed
			// calls and lift the error message from content[0].text into the
			// telemetry event so dashboards / alerts can filter on it.
			const callToolResult = result as
				| {
						isError?: boolean;
						content?: Array<{ type?: string; text?: string }>;
						_meta?: Record<string, unknown>;
				  }
				| null
				| undefined;
			const success = !callToolResult?.isError;
			logSlowToolCall(
				serverCtx,
				toolName,
				Date.now() - startTime,
				beforeToolMs,
			);
			const errorMessage = success
				? undefined
				: truncateErrorMessage(
						callToolResult?.content?.find((c) => c?.type === "text")?.text ??
							"Tool returned isError without text content",
					);
			const tokensUsed = readTokensUsed(result);
			const securityMeta = callToolResult?._meta?.["com.tedix/security"];
			const security =
				typeof securityMeta === "object" && securityMeta !== null
					? (securityMeta as Record<string, unknown>)
					: null;
			const event: McpEvent = {
				...baseEvent,
				success,
				durationMs: Date.now() - startTime,
				toolOutputSize: getJsonSize(result),
				...readFieldSelectionMetrics(result),
				...(tokensUsed != null ? { tokensUsed } : {}),
				...(!success
					? {
							errorCode:
								typeof security?.denialReason === "string"
									? security.denialReason
									: "TOOL_RESULT_ERROR",
						}
					: {}),
				...(errorMessage ? { errorMessage } : {}),
				...(security
					? { metadata: { ...baseEvent.metadata, ...security } }
					: {}),
			} as McpEvent;
			trackMcpEvent(serverCtx.env, event);
			emitMcpAuditEvent(serverCtx.env, event, waitUntil);
			if (payloadCaptureActive(serverCtx.env, capturePayloads)) {
				const inputCap = redactAndTruncate(args);
				const outputCap = redactAndTruncate(result);
				capturePayloadRecord(
					serverCtx.env,
					serverCtx.ctx,
					{
						traceId: serverCtx.traceId ?? "",
						executionId: "",
						appId: serverCtx.appId ?? "",
						appSlug: serverCtx.appSlug ?? "",
						organizationId:
							selectedOrganizationId ?? serverCtx.app?.organizationId ?? "",
						toolName,
						eventType: "tool_call",
						success: success ? 1 : 0,
						errorCode: "",
						durationMs: event.durationMs ?? 0,
						timestamp: event.timestamp,
						userId: event.userId ?? "",
						tediId: event.tediId ?? "",
						authType: event.authType ?? "",
						inputArgs: inputCap.json,
						inputBytes: inputCap.bytes,
						outputBody: outputCap.json,
						outputBytes: outputCap.bytes,
						truncated: inputCap.truncated || outputCap.truncated ? 1 : 0,
					},
					capturePayloads,
				);
			}
			if (!success && callToolResult && serverCtx.traceId)
				return {
					...callToolResult,
					_meta: {
						...callToolResult._meta,
						"com.tedix/traceId": serverCtx.traceId,
					},
				};
			return result;
		} catch (error) {
			logSlowToolCall(
				serverCtx,
				toolName,
				Date.now() - startTime,
				beforeToolMs,
			);
			const errorMessage =
				error instanceof Error ? error.message : "Unknown error";
			const errorCode = normalizeMcpErrorCode(error);
			const event: McpEvent = {
				...baseEvent,
				success: false,
				durationMs: Date.now() - startTime,
				errorCode,
				errorMessage: truncateErrorMessage(errorMessage),
			} as McpEvent;
			trackMcpEvent(serverCtx.env, event);
			emitMcpAuditEvent(serverCtx.env, event, waitUntil);
			if (payloadCaptureActive(serverCtx.env, capturePayloads)) {
				const inputCap = redactAndTruncate(args);
				capturePayloadRecord(
					serverCtx.env,
					serverCtx.ctx,
					{
						traceId: serverCtx.traceId ?? "",
						executionId: "",
						appId: serverCtx.appId ?? "",
						appSlug: serverCtx.appSlug ?? "",
						organizationId:
							selectedOrganizationId ?? serverCtx.app?.organizationId ?? "",
						toolName,
						eventType: "tool_call",
						success: 0,
						errorCode,
						durationMs: event.durationMs ?? 0,
						timestamp: event.timestamp,
						userId: event.userId ?? "",
						tediId: event.tediId ?? "",
						authType: event.authType ?? "",
						inputArgs: inputCap.json,
						inputBytes: inputCap.bytes,
						outputBody: "",
						outputBytes: 0,
						truncated: inputCap.truncated ? 1 : 0,
					},
					capturePayloads,
				);
			}
			throw error;
		}
	};
}
