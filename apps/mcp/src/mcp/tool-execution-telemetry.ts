import { redactPersonalDataValue } from "@tedix/mcp-shared/personal-data-redact";
import { personalDataRedactionEnabled } from "./personal-data-redaction";
import type { AppTool, ServerContext } from "./server-context";
import {
	buildCallerTelemetryFields,
	emitMcpAuditEvent,
	getJsonSize,
	type McpEvent,
	normalizeMcpErrorCode,
	trackMcpEvent,
	truncateErrorMessage,
} from "./utils/analytics";
import {
	capturePayloadRecord,
	payloadCaptureActive,
	redactAndTruncate,
} from "./utils/payload-capture";
import type { executeWithHandler } from "./tool-execution-handler";
import { readFieldSelectionMetrics } from "./field-selection";
import { toolRiskAuditMetadata } from "./tool-risk-policy";
/** Record inner calls against their parent Code Mode execution. */
export async function recordCodeModeToolCall(
	agent: ServerContext,
	tool: AppTool,
	args: Record<string, unknown>,
	executionId: string,
	run: () => ReturnType<typeof executeWithHandler>,
): ReturnType<typeof executeWithHandler> {
	const startTime = Date.now();
	const callerFields = buildCallerTelemetryFields(
		agent.callerIdentity,
		agent.personalAgentSession,
	);
	const baseEvent: Partial<McpEvent> = {
		timestamp: new Date().toISOString(),
		eventType: "tool_call",
		appId: agent.appId,
		appSlug: agent.appSlug,
		organizationId: agent.app?.organizationId,
		toolName: tool.toolId,
		toolInputSize: getJsonSize(args),
		...callerFields,
		traceId: agent.traceId,
		executionId,
		metadata: {
			...callerFields.metadata,
			...toolRiskAuditMetadata(tool),
		},
	};
	const waitUntil = agent.ctx.waitUntil.bind(agent.ctx);
	const capturePayloads = (
		agent.appMetadata?.mcpConfig as
			| { capturePayloads?: boolean }
			| null
			| undefined
	)?.capturePayloads;

	try {
		const result = await run();
		const errorMessage = result.isError
			? truncateErrorMessage(
					result.content.find((content) => content.type === "text")?.text ??
						"Tool returned isError without text content",
				)
			: undefined;
		const securityMeta = result._meta?.["com.tedix/security"];
		const security =
			typeof securityMeta === "object" && securityMeta !== null
				? (securityMeta as Record<string, string | number | boolean>)
				: null;
		const toolError = result._meta?.["tedix/error"];
		const toolErrorCode =
			typeof toolError === "object" && toolError !== null
				? (toolError as { code?: unknown }).code
				: undefined;
		const resultErrorCode =
			typeof security?.denialReason === "string"
				? security.denialReason
				: typeof toolErrorCode === "string"
					? toolErrorCode
					: undefined;
		const event: McpEvent = {
			...baseEvent,
			success: !result.isError,
			durationMs: Date.now() - startTime,
			toolOutputSize: getJsonSize(result),
			...readFieldSelectionMetrics(result),
			...(typeof result.tokensUsed === "number"
				? { tokensUsed: result.tokensUsed }
				: {}),
			...(errorMessage ? { errorMessage } : {}),
			...(security && {
				metadata: {
					...baseEvent.metadata,
					...security,
				},
			}),
			...(result.isError && resultErrorCode && { errorCode: resultErrorCode }),
		} as McpEvent;
		trackMcpEvent(agent.env, event);
		emitMcpAuditEvent(agent.env, event, waitUntil);
		if (payloadCaptureActive(agent.env, capturePayloads)) {
			// A masked response keeps the caller's arguments out of the capture too.
			const inputCap = redactAndTruncate(
				result._meta?.["tedix/personalDataRedaction"]
					? redactPersonalDataValue(args)
					: args,
			);
			const outputCap = redactAndTruncate(result);
			capturePayloadRecord(
				agent.env,
				agent.ctx,
				{
					traceId: agent.traceId ?? "",
					executionId,
					appId: agent.appId ?? "",
					appSlug: agent.appSlug ?? "",
					organizationId: agent.app?.organizationId ?? "",
					toolName: tool.toolId,
					eventType: "tool_call",
					success: result.isError ? 0 : 1,
					errorCode: event.errorCode ?? "",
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
		return result;
	} catch (error) {
		const event: McpEvent = {
			...baseEvent,
			success: false,
			durationMs: Date.now() - startTime,
			errorCode: normalizeMcpErrorCode(error),
			errorMessage: truncateErrorMessage(
				error instanceof Error ? error.message : String(error),
			),
		} as McpEvent;
		trackMcpEvent(agent.env, event);
		emitMcpAuditEvent(agent.env, event, waitUntil);
		if (payloadCaptureActive(agent.env, capturePayloads)) {
			const inputCap = redactAndTruncate(
				capturePayloads &&
					tool.sensitiveData === true &&
					(await personalDataRedactionEnabled(agent))
					? redactPersonalDataValue(args)
					: args,
			);
			capturePayloadRecord(
				agent.env,
				agent.ctx,
				{
					traceId: agent.traceId ?? "",
					executionId,
					appId: agent.appId ?? "",
					appSlug: agent.appSlug ?? "",
					organizationId: agent.app?.organizationId ?? "",
					toolName: tool.toolId,
					eventType: "tool_call",
					success: 0,
					errorCode: normalizeMcpErrorCode(error),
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
}
