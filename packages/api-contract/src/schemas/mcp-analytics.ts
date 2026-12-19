/** Datapoint builders for inbound MCP and Code Mode activity. */
export interface McpAnalyticsDataPointEvent {
	clientComponent?: string;
	cliVersion?: string;
	eventType: string;
	appId?: string;
	appSlug?: string;
	organizationId?: string;
	toolName?: string;
	errorCode?: string;
	sessionId?: string;
	userId?: string;
	tediId?: string;
	authType?: string;
	executionId?: string;
	traceId?: string;
	registrationMethod?: "pre_registered" | "cimd" | "dcr";
	success?: boolean;
	durationMs?: number;
	toolInputSize?: number;
	responseBytesBefore?: number;
	responseBytesAfter?: number;
	toolOutputSize?: number;
	tokensUsed?: number;
}

export interface McpCodeModeAnalyticsDataPointEvent extends McpAnalyticsDataPointEvent {
	durationMs?: number;
	codeLength?: number;
	toolCount?: number;
	namespaceCount?: number;
	// Cost-shape fields. Appended AFTER the original five
	// doubles so existing positional Analytics Engine queries keep reading the
	// same columns.
	/** Exact chars of the serialized model-facing result text. */
	resultChars?: number;
	/** resultChars / 4 — same heuristic as the truncation budget. */
	resultTokensApprox?: number;
	resultTruncated?: boolean;
	/** discover.search/describe invocations inside this execution. */
	discoverCalls?: number;
	/** How many of those requested schemas (includeParameters/describe). */
	discoverParameterRequests?: number;
	/** rpc: serialized chars of the inner tool result returned to the sandbox. */
	innerResultChars?: number;
	/** exec: serialized chars of all discover.search/describe/list_namespaces results. */
	discoverResultChars?: number;
	/** list: serialized chars of the tools/list or server/discover result. */
	listChars?: number;
	/** list: wrapper catalog; exec: scope-authorized underlying tool names, descriptions and input schemas. */
	catalogChars?: number;
	catalogToolCount?: number;
	/** exec: whole configured catalog was loaded and every schema length is known. */
	catalogComplete?: boolean;
	/** exec: Dynamic Worker loads started; 0 means the worker-free path ran. */
	workerLoads?: number;
}

export function buildMcpAnalyticsDataPoint(event: McpAnalyticsDataPointEvent): {
	blobs: string[];
	doubles: number[];
	indexes: string[];
} {
	return {
		blobs: [
			event.eventType,
			event.appId || "unknown",
			event.appSlug || "",
			event.organizationId || "unknown",
			event.toolName || "",
			event.errorCode || "",
			event.sessionId || "",
			event.userId || "",
			event.tediId || "",
			event.authType || "anonymous",
			event.executionId || "",
			event.traceId || "",
			event.registrationMethod || "",
			event.clientComponent || "",
			event.cliVersion || "",
		],
		doubles: [
			event.success ? 1 : 0,
			event.durationMs || 0,
			event.toolInputSize || 0,
			event.toolOutputSize || 0,
			event.tokensUsed || 0,
			...(event.eventType === "tool_call"
				? [event.responseBytesBefore || 0, event.responseBytesAfter || 0]
				: []),
		],
		indexes: [event.appId || "unknown"],
	};
}

export function buildMcpCodeModeAnalyticsDataPoint(
	event: McpCodeModeAnalyticsDataPointEvent,
): {
	blobs: string[];
	doubles: number[];
	indexes: string[];
} {
	const dataPoint = buildMcpAnalyticsDataPoint(event);
	dataPoint.doubles = [
		event.success ? 1 : 0,
		event.durationMs || 0,
		event.codeLength || 0,
		event.toolCount || 0,
		event.namespaceCount || 0,
		// Appended fields — order is load-bearing for positional AE queries.
		event.resultChars || 0,
		event.resultTokensApprox || 0,
		event.resultTruncated ? 1 : 0,
		event.discoverCalls || 0,
		event.discoverParameterRequests || 0,
		event.innerResultChars || 0,
		event.discoverResultChars || 0,
		event.listChars || 0,
		event.catalogChars || 0,
		event.catalogToolCount || 0,
		event.workerLoads || 0,
		event.catalogComplete ? 1 : 0,
	];
	return dataPoint;
}
