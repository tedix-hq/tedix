import { LaneTelemetryInputSchema } from "@tedix/api-contract/schemas/work-agent-sessions";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { LaneObservation } from "./lane-telemetry";

type UsageSample = NonNullable<LaneObservation["usageSamples"]>[number];

const MAX_SAMPLES = 10_000;
const MAX_TOOLS = 200;

export interface OtlpLaneSnapshot {
	model: string | null;
	provider: string | null;
	tools: Record<string, number>;
	usage: LaneObservation["usage"];
	usageSamples?: UsageSample[];
	turns: number;
}

function otelScalar(value: unknown): string | number | boolean | undefined {
	if (!isRecord(value)) return undefined;
	if (typeof value.stringValue === "string") return value.stringValue;
	if (typeof value.boolValue === "boolean") return value.boolValue;
	if (typeof value.intValue === "number" && Number.isFinite(value.intValue))
		return Math.trunc(value.intValue);
	if (typeof value.intValue === "string" && /^-?\d+$/.test(value.intValue)) {
		const parsed = Number(value.intValue);
		if (Number.isSafeInteger(parsed)) return parsed;
	}
	if (
		typeof value.doubleValue === "number" &&
		Number.isFinite(value.doubleValue)
	)
		return value.doubleValue;
	return undefined;
}

function otelAttributes(
	list: unknown,
): Record<string, string | number | boolean> {
	const out: Record<string, string | number | boolean> = {};
	if (!Array.isArray(list)) return out;
	for (const entry of list) {
		if (!isRecord(entry) || typeof entry.key !== "string") continue;
		const val = otelScalar(entry.value);
		if (val !== undefined) out[entry.key] = val;
	}
	return out;
}

function nonNegInt(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0)
		return value;
	if (typeof value === "string" && /^\d+$/.test(value)) {
		const parsed = Number(value);
		if (Number.isSafeInteger(parsed)) return parsed;
	}
	return undefined;
}

function boundedString(value: unknown, max: number): string | undefined {
	return typeof value === "string" && value.length > 0
		? value.slice(0, max)
		: undefined;
}

export function createOtlpLaneCollector(defaultModel: string | null = null) {
	let model: string | null = defaultModel;
	let provider: string | null = null;
	const tools: Record<string, number> = {};
	const samples: UsageSample[] = [];
	const seenRecords = new Set<string>();
	const seenTools = new Set<string>();
	let incompleteSamples = false;
	const metricTotals = {
		uncachedInput: 0,
		cached: 0,
		cacheWrite: 0,
		output: 0,
		reasoning: 0,
		hasData: false,
	};

	const recordTool = (name: string | undefined, dedupId?: string) => {
		if (!name) return;
		if (dedupId) {
			if (seenTools.has(dedupId)) return;
			seenTools.add(dedupId);
		}
		if (!Object.hasOwn(tools, name) && Object.keys(tools).length >= MAX_TOOLS)
			return;
		tools[name] = (tools[name] ?? 0) + 1;
	};

	const recordSample = (
		raw: {
			model?: string;
			provider?: string;
			input: number;
			cached: number;
			cacheWrite: number;
			output: number;
			reasoning: number;
			inputIncludesCache: boolean;
		},
		dedupId?: string,
	) => {
		if (dedupId) {
			if (seenRecords.has(dedupId)) return;
			seenRecords.add(dedupId);
		}
		if (raw.provider) provider = raw.provider;
		if (raw.model) model = raw.model;
		const totalInput = raw.inputIncludesCache
			? Math.max(raw.input, raw.cached + raw.cacheWrite)
			: raw.input + raw.cached + raw.cacheWrite;
		const totalOutput = Math.max(raw.output, raw.reasoning);
		if (totalInput === 0 && totalOutput === 0) return;
		const sampleModel = raw.model ?? model;
		if (!sampleModel || samples.length >= MAX_SAMPLES) {
			incompleteSamples = true;
			metricTotals.uncachedInput += Math.max(
				0,
				totalInput - raw.cached - raw.cacheWrite,
			);
			metricTotals.cached += raw.cached;
			metricTotals.cacheWrite += raw.cacheWrite;
			metricTotals.output += totalOutput;
			metricTotals.reasoning += raw.reasoning;
			metricTotals.hasData = true;
			return;
		}
		const parsed = LaneTelemetryInputSchema.shape.usageSamples
			.unwrap()
			.element.safeParse({
				model: sampleModel,
				input: totalInput,
				cached: raw.cached,
				output: totalOutput,
				reasoning: raw.reasoning,
				cacheWrite: raw.cacheWrite,
			});
		if (!parsed.success) {
			incompleteSamples = true;
			return;
		}
		samples.push(parsed.data);
	};

	const inspectEventOrSpan = (
		name: string | undefined,
		attrs: Record<string, string | number | boolean>,
		dedupId?: string,
	) => {
		const evProvider = boundedString(
			attrs["gen_ai.provider.name"] ?? attrs["gen_ai.system"] ?? attrs.provider,
			80,
		);
		const evModel = boundedString(
			attrs["gen_ai.response.model"] ??
				attrs["gen_ai.request.model"] ??
				attrs.model,
			200,
		);
		if (evProvider) provider = evProvider;
		if (evModel) model = evModel;

		const opName = boundedString(attrs["gen_ai.operation.name"], 80);
		const genAiTool = boundedString(attrs["gen_ai.tool.name"], 200);
		if (genAiTool && (opName === "execute_tool" || !opName)) {
			recordTool(
				genAiTool,
				boundedString(attrs["gen_ai.tool.call.id"], 200) ?? dedupId,
			);
		} else if (
			name === "claude_code.tool_result" ||
			name === "codex.tool_result" ||
			name === "codex.tool.call"
		) {
			recordTool(
				boundedString(attrs.tool_name ?? attrs.name, 200),
				boundedString(attrs.call_id ?? attrs.tool_call_id, 200) ?? dedupId,
			);
		}

		// 1. Claude Code OTLP event (`input_tokens` excludes cache read/write).
		if (name === "claude_code.api_request") {
			const inp = nonNegInt(attrs.input_tokens);
			const out = nonNegInt(attrs.output_tokens);
			if (inp !== undefined || out !== undefined) {
				recordSample(
					{
						model: evModel,
						provider: evProvider ?? "anthropic",
						input: inp ?? 0,
						cached:
							nonNegInt(
								attrs.cache_read_tokens ?? attrs.cache_read_input_tokens,
							) ?? 0,
						cacheWrite:
							nonNegInt(
								attrs.cache_creation_tokens ??
									attrs.cache_creation_input_tokens,
							) ?? 0,
						output: out ?? 0,
						reasoning: 0,
						inputIncludesCache: false,
					},
					dedupId,
				);
				return;
			}
		}

		// 2. Codex CLI OTLP event/span (`input_tokens` includes `cached_input_tokens`).
		if (
			name === "codex.api_request" ||
			name === "codex.turn.token_usage" ||
			(name === "codex.sse_event" &&
				attrs["event.kind"] === "response.completed")
		) {
			const inp = nonNegInt(attrs.input_tokens);
			const out = nonNegInt(attrs.output_tokens);
			if (inp !== undefined || out !== undefined) {
				recordSample(
					{
						model: evModel,
						provider: evProvider ?? "openai",
						input: inp ?? 0,
						cached: nonNegInt(attrs.cached_input_tokens) ?? 0,
						cacheWrite: nonNegInt(attrs.cache_write_input_tokens) ?? 0,
						output: out ?? 0,
						reasoning: nonNegInt(attrs.reasoning_output_tokens) ?? 0,
						inputIncludesCache: true,
					},
					boundedString(attrs.response_id, 200) ?? dedupId,
				);
				return;
			}
		}

		// 3. Standard OpenTelemetry GenAI Semantic Conventions (`gen_ai.usage.*`).
		const genIn = nonNegInt(
			attrs["gen_ai.usage.input_tokens"] ?? attrs["gen_ai.usage.prompt_tokens"],
		);
		const genOut = nonNegInt(
			attrs["gen_ai.usage.output_tokens"] ??
				attrs["gen_ai.usage.completion_tokens"],
		);
		const genCacheRead = nonNegInt(
			attrs["gen_ai.usage.cache_read.input_tokens"],
		);
		const genCacheWrite = nonNegInt(
			attrs["gen_ai.usage.cache_creation.input_tokens"],
		);
		const genReasoning = nonNegInt(attrs["gen_ai.usage.reasoning_tokens"]);
		if (
			genIn !== undefined ||
			genOut !== undefined ||
			genCacheRead !== undefined ||
			genCacheWrite !== undefined
		) {
			const sys = (evProvider ?? "").toLowerCase();
			// Anthropic & Google report uncached input_tokens separately from cache reads/writes;
			// OpenAI/Azure report cached tokens as a subset of input_tokens.
			const separateCache =
				sys.includes("anthropic") ||
				sys.includes("google") ||
				sys.includes("vertex") ||
				sys.includes("gemini") ||
				(genIn !== undefined &&
					genIn < (genCacheRead ?? 0) + (genCacheWrite ?? 0));
			recordSample(
				{
					model: evModel,
					provider: evProvider,
					input: genIn ?? 0,
					cached: genCacheRead ?? 0,
					cacheWrite: genCacheWrite ?? 0,
					output: genOut ?? 0,
					reasoning: genReasoning ?? 0,
					inputIncludesCache: !separateCache,
				},
				boundedString(attrs["gen_ai.response.id"], 200) ?? dedupId,
			);
		}
	};

	const ingest = (payload: unknown) => {
		if (!isRecord(payload)) return;

		for (const rs of Array.isArray(payload.resourceSpans)
			? payload.resourceSpans
			: []) {
			if (!isRecord(rs)) continue;
			const resAttrs = otelAttributes(
				isRecord(rs.resource) ? rs.resource.attributes : undefined,
			);
			for (const ss of Array.isArray(rs.scopeSpans) ? rs.scopeSpans : []) {
				if (!isRecord(ss)) continue;
				for (const span of Array.isArray(ss.spans) ? ss.spans : []) {
					if (!isRecord(span)) continue;
					const attrs = {
						...resAttrs,
						...otelAttributes(span.attributes),
					};
					const spanId = boundedString(span.spanId, 128);
					inspectEventOrSpan(
						boundedString(span.name, 200),
						attrs,
						spanId ? `span:${spanId}` : undefined,
					);
					for (const [idx, ev] of (Array.isArray(span.events)
						? span.events
						: []
					).entries()) {
						if (!isRecord(ev)) continue;
						inspectEventOrSpan(
							boundedString(ev.name, 200),
							{ ...attrs, ...otelAttributes(ev.attributes) },
							spanId ? `span:${spanId}:ev:${idx}` : undefined,
						);
					}
				}
			}
		}

		for (const rl of Array.isArray(payload.resourceLogs)
			? payload.resourceLogs
			: []) {
			if (!isRecord(rl)) continue;
			const resAttrs = otelAttributes(
				isRecord(rl.resource) ? rl.resource.attributes : undefined,
			);
			for (const sl of Array.isArray(rl.scopeLogs) ? rl.scopeLogs : []) {
				if (!isRecord(sl)) continue;
				for (const lr of Array.isArray(sl.logRecords) ? sl.logRecords : []) {
					if (!isRecord(lr)) continue;
					const attrs = {
						...resAttrs,
						...otelAttributes(lr.attributes),
					};
					const eventName =
						boundedString(attrs["event.name"], 200) ??
						boundedString(otelScalar(lr.body), 200);
					const timeKey = boundedString(
						lr.timeUnixNano ?? lr.observedTimeUnixNano,
						64,
					);
					inspectEventOrSpan(
						eventName,
						attrs,
						timeKey && eventName ? `log:${eventName}:${timeKey}` : undefined,
					);
				}
			}
		}

		for (const rm of Array.isArray(payload.resourceMetrics)
			? payload.resourceMetrics
			: []) {
			if (!isRecord(rm)) continue;
			const resAttrs = otelAttributes(
				isRecord(rm.resource) ? rm.resource.attributes : undefined,
			);
			for (const sm of Array.isArray(rm.scopeMetrics) ? rm.scopeMetrics : []) {
				if (!isRecord(sm)) continue;
				for (const metric of Array.isArray(sm.metrics) ? sm.metrics : []) {
					if (!isRecord(metric) || typeof metric.name !== "string") continue;
					if (
						metric.name !== "gen_ai.client.token.usage" &&
						metric.name !== "claude_code.token.usage" &&
						metric.name !== "codex.turn.token_usage"
					)
						continue;
					const container = isRecord(metric.sum)
						? metric.sum
						: isRecord(metric.histogram)
							? metric.histogram
							: isRecord(metric.gauge)
								? metric.gauge
								: undefined;
					if (!container || !Array.isArray(container.dataPoints)) continue;
					const isCumulative = container.aggregationTemporality === 2;
					for (const dp of container.dataPoints) {
						if (!isRecord(dp)) continue;
						const attrs = { ...resAttrs, ...otelAttributes(dp.attributes) };
						const mModel = boundedString(
							attrs["gen_ai.response.model"] ??
								attrs["gen_ai.request.model"] ??
								attrs.model,
							200,
						);
						const mProv = boundedString(
							attrs["gen_ai.provider.name"] ?? attrs["gen_ai.system"],
							80,
						);
						if (mModel) model = mModel;
						if (mProv) provider = mProv;
						const rawVal =
							nonNegInt(dp.asInt) ??
							(typeof dp.asDouble === "number" &&
							Number.isFinite(dp.asDouble) &&
							dp.asDouble >= 0
								? Math.round(dp.asDouble)
								: nonNegInt(dp.sum));
						if (rawVal === undefined) continue;
						const tokenType = String(
							attrs["gen_ai.token.type"] ?? attrs.type ?? "",
						).toLowerCase();
						if (!tokenType) continue;
						metricTotals.hasData = true;
						const assign = (
							field:
								| "uncachedInput"
								| "cached"
								| "cacheWrite"
								| "output"
								| "reasoning",
						) => {
							metricTotals[field] = isCumulative
								? Math.max(metricTotals[field], rawVal)
								: metricTotals[field] + rawVal;
						};
						if (tokenType === "input" || tokenType === "prompt")
							assign("uncachedInput");
						else if (tokenType === "output" || tokenType === "completion")
							assign("output");
						else if (
							tokenType === "cache_read" ||
							tokenType === "cacheRead".toLowerCase() ||
							tokenType === "cached"
						)
							assign("cached");
						else if (
							tokenType === "cache_creation" ||
							tokenType === "cachewrite"
						)
							assign("cacheWrite");
						else if (tokenType === "reasoning" || tokenType === "thinking")
							assign("reasoning");
					}
				}
			}
		}
	};

	const snapshot = (): OtlpLaneSnapshot => {
		if (samples.length > 0 && !incompleteSamples) {
			const usage = samples.reduce(
				(acc, s) => ({
					input: acc.input + s.input,
					cached: acc.cached + s.cached,
					output: acc.output + s.output,
					reasoning: acc.reasoning + s.reasoning,
				}),
				{ input: 0, cached: 0, output: 0, reasoning: 0 },
			);
			return {
				model,
				provider,
				tools: { ...tools },
				usage,
				usageSamples: [...samples],
				turns: samples.length,
			};
		}
		if (samples.length > 0 || metricTotals.hasData) {
			const fromSamples = samples.reduce(
				(acc, s) => ({
					input: acc.input + s.input,
					cached: acc.cached + s.cached,
					output: acc.output + s.output,
					reasoning: acc.reasoning + s.reasoning,
				}),
				{ input: 0, cached: 0, output: 0, reasoning: 0 },
			);
			const metricInput =
				metricTotals.uncachedInput +
				metricTotals.cached +
				metricTotals.cacheWrite;
			const metricOutput = Math.max(
				metricTotals.output,
				metricTotals.reasoning,
			);
			const usage = samples.length
				? {
						input: fromSamples.input + metricInput,
						cached: fromSamples.cached + metricTotals.cached,
						output: fromSamples.output + metricOutput,
						reasoning: fromSamples.reasoning + metricTotals.reasoning,
					}
				: {
						input: metricInput,
						cached: metricTotals.cached,
						output: metricOutput,
						reasoning: metricTotals.reasoning,
					};
			return {
				model,
				provider,
				tools: { ...tools },
				usage: usage.input || usage.output ? usage : null,
				turns: samples.length,
			};
		}
		return {
			model,
			provider,
			tools: { ...tools },
			usage: null,
			turns: 0,
		};
	};

	return { ingest, snapshot };
}
