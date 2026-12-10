import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import type * as z from "zod";
import { LaneTelemetryInputSchema } from "@tedix/api-contract/schemas/work-agent-sessions";
import { agentTraits } from "./agent-traits";
import {
	bounded,
	positiveInt,
	textContent,
	type TranscriptState,
} from "./lane-transcript-parsers";

export type LaneObservation = z.output<typeof LaneTelemetryInputSchema>;

export function parseAtifUsage(
	metrics: Record<string, unknown> | undefined,
): LaneObservation["usage"] {
	const result = LaneTelemetryInputSchema.shape.usage.safeParse({
		input: metrics?.total_prompt_tokens,
		output: metrics?.total_completion_tokens,
		cached: metrics?.total_cached_tokens ?? 0,
		reasoning: 0,
	});
	return result.success ? result.data : null;
}

export function parseAtifTelemetry(
	trajectory: {
		final_metrics?: Record<string, unknown>;
		agent?: { model_name?: string };
		steps?: {
			source?: string;
			model_name?: string;
			timestamp?: string;
			metrics?: Record<string, unknown>;
		}[];
	},
	defaultModel: string | null,
	usageSince?: number,
): Pick<LaneObservation, "usage" | "usageSamples"> {
	const usage =
		usageSince === undefined ? parseAtifUsage(trajectory.final_metrics) : null;
	const samples: NonNullable<LaneObservation["usageSamples"]> = [];
	for (const step of trajectory.steps ?? []) {
		if (step.source !== "agent") continue;
		if (usageSince !== undefined) {
			const at = Date.parse(step.timestamp ?? "");
			if (!Number.isFinite(at)) return { usage: null };
			if (at < usageSince) continue;
		}
		const parsed = LaneTelemetryInputSchema.shape.usageSamples
			.unwrap()
			.element.safeParse({
				model: step.model_name ?? trajectory.agent?.model_name ?? defaultModel,
				input: step.metrics?.prompt_tokens,
				output: step.metrics?.completion_tokens,
				cached: step.metrics?.cached_tokens ?? 0,
				reasoning: 0,
				cacheWrite: 0,
			});
		// An incomplete export must not become a fully priced session.
		if (!parsed.success || samples.length === 10000) return { usage };
		samples.push(parsed.data);
	}
	if (!samples.length) return { usage };
	return {
		usage:
			usage ??
			samples.reduce(
				(total, sample) => ({
					input: total.input + sample.input,
					output: total.output + sample.output,
					cached: total.cached + sample.cached,
					reasoning: 0,
				}),
				{ input: 0, output: 0, cached: 0, reasoning: 0 },
			),
		usageSamples: samples,
	};
}
export interface ParsedLane {
	modelTurns: number;
	sessionKey: string;
	cwd: string;
	source: string;
	telemetry: LaneObservation;
}
export function laneTranscriptParser(executor: string) {
	return agentTraits(executor).transcript;
}

export function laneTranscriptReader(executor: LaneObservation["executor"]) {
	const parser = laneTranscriptParser(executor);
	return parser && { harness: executor, locate: parser.locate };
}

export async function parseLaneTranscript(
	path: string,
	executor: LaneObservation["executor"],
	usageSince?: number,
): Promise<ParsedLane> {
	const parser = laneTranscriptParser(executor);
	const telemetry: LaneObservation = {
		executor,
		model: null,
		provider: agentTraits(executor).provider ?? "anthropic",
		reasoningEffort: null,
		brief: "",
		startedAt: "",
		finishedAt: null,
		heartbeatAt: "",
		tools: {},
		usage: null,
		finalMessage: "",
		outcome: null,
		shas: [],
		workItems: [],
		corrections: [],
		source: "import",
	};
	const state: TranscriptState = {
		telemetry,
		sessionKey: parser?.sessionFromPath?.(path) ?? "",
		cwd: "",
		completedAt: null,
		earlierCodexUsage: null,
		messages: new Map(),
		calls: new Set(),
		codexRequestIds: new Set(),
		codexRequests: new Map(),
	};
	let source = "";
	const samples: NonNullable<LaneObservation["usageSamples"]> = [];
	let modelTurns = 0;
	for await (const line of createInterface({
		input: createReadStream(path),
		crlfDelay: Infinity,
	})) {
		let row;
		try {
			row = JSON.parse(line);
		} catch {
			continue;
		}
		const at = row.timestamp ?? row.created_at;
		const inUsageWindow =
			usageSince === undefined || Date.parse(at) >= usageSince;
		if (typeof at === "string" && Number.isFinite(Date.parse(at))) {
			if (!telemetry.startedAt)
				telemetry.startedAt = new Date(at).toISOString();
			telemetry.heartbeatAt = new Date(at).toISOString();
		}
		const p = row.payload ?? {};
		if (row.type === "session_meta") {
			state.sessionKey = p.id ?? p.session_id ?? "";
			state.cwd = p.cwd ?? "";
			source = p.originator ?? p.source ?? "";
			telemetry.provider = p.model_provider ?? telemetry.provider;
		}
		if (row.type === "turn_context") {
			telemetry.model = p.model ?? telemetry.model;
			telemetry.reasoningEffort =
				p.effort ?? p.reasoning_effort ?? telemetry.reasoningEffort;
		}
		if (
			row.type === "event_msg" &&
			p.type === "token_count" &&
			p.info?.total_token_usage
		) {
			const u = p.info.total_token_usage;
			const prior = telemetry.usage;
			if (u.input_tokens !== prior?.input || u.output_tokens !== prior?.output)
				modelTurns++;
			telemetry.usage = {
				input: u.input_tokens,
				cached: u.cached_input_tokens ?? 0,
				output: u.output_tokens,
				reasoning: u.reasoning_output_tokens ?? 0,
			};
			if (!inUsageWindow) state.earlierCodexUsage = telemetry.usage;
			const last = p.info.last_token_usage;
			const delta = {
				input: u.input_tokens - (prior?.input ?? 0),
				cached: (u.cached_input_tokens ?? 0) - (prior?.cached ?? 0),
				output: u.output_tokens - (prior?.output ?? 0),
				reasoning: (u.reasoning_output_tokens ?? 0) - (prior?.reasoning ?? 0),
			};
			// A cumulative duplicate is not another request; incomplete deltas stay unpriced.
			if (
				inUsageWindow &&
				last &&
				telemetry.model &&
				delta.input === last.input_tokens &&
				delta.output === last.output_tokens &&
				(delta.input || delta.output)
			) {
				const modelContextWindow = positiveInt(p.info.model_context_window);
				samples.push({
					model: telemetry.model,
					...delta,
					cacheWrite: last.cache_write_input_tokens ?? 0,
					...(modelContextWindow && { modelContextWindow }),
				});
			}
		}
		if (row.type === "response_item") {
			if (
				["function_call", "custom_tool_call"].includes(p.type) &&
				typeof p.name === "string" &&
				!state.calls.has(p.call_id ?? `${row.ordinal}`)
			) {
				state.calls.add(p.call_id ?? `${row.ordinal}`);
				telemetry.tools[p.name] = (telemetry.tools[p.name] ?? 0) + 1;
			}
			if (p.type === "message" && p.role === "user" && !telemetry.brief) {
				const content = textContent(p.content);
				// Environment and repository instruction envelopes are not the lane brief.
				if (
					!content.startsWith("# AGENTS.md") &&
					!content.startsWith("<environment_context>")
				)
					telemetry.brief = bounded(content);
			}
			if (
				p.type === "message" &&
				p.role === "assistant" &&
				p.phase === "final_answer"
			)
				telemetry.finalMessage = bounded(textContent(p.content));
		}
		if (row.type === "event_msg") {
			if (p.type === "user_message") {
				if (!telemetry.brief) telemetry.brief = bounded(p.message ?? "");
				else if (
					telemetry.corrections.length < 20 &&
					typeof p.message === "string" &&
					bounded(p.message) !== telemetry.brief
				)
					telemetry.corrections.push(bounded(p.message).slice(0, 2000));
			}
			if (p.type === "agent_message")
				telemetry.finalMessage = bounded(p.message ?? "");
			if (p.type === "task_started") {
				state.completedAt = null;
				telemetry.outcome = null;
			}
			if (p.type === "task_complete") {
				state.completedAt = telemetry.heartbeatAt;
				telemetry.finalMessage = bounded(
					p.last_agent_message ?? telemetry.finalMessage,
				);
			}
			if (p.type === "turn_aborted") {
				state.completedAt = telemetry.heartbeatAt;
				telemetry.outcome = "stopped";
			}
		}
		parser?.row(state, row, inUsageWindow);
	}
	if (!state.sessionKey || !telemetry.startedAt)
		throw new Error("Transcript has no session identity or timestamps");
	if (state.earlierCodexUsage && telemetry.usage) {
		const usage = {
			input: telemetry.usage.input - state.earlierCodexUsage.input,
			cached: telemetry.usage.cached - state.earlierCodexUsage.cached,
			output: telemetry.usage.output - state.earlierCodexUsage.output,
			reasoning: telemetry.usage.reasoning - state.earlierCodexUsage.reasoning,
		};
		telemetry.usage =
			usage.input || usage.output
				? (LaneTelemetryInputSchema.shape.usage.safeParse(usage).data ?? null)
				: null;
	}
	if (parser?.perMessageUsage && state.messages.size)
		telemetry.usage = [...state.messages.values()].reduce(
			(total, u) => ({
				input: total.input + u.input,
				cached: total.cached + u.cached,
				output: total.output + u.output,
				reasoning: total.reasoning + u.reasoning,
			}),
			{ input: 0, cached: 0, output: 0, reasoning: 0 },
		);
	if (parser?.perMessageUsage) {
		const validSamples = [...state.messages.values()].filter(
			(m) => m.model.length > 0,
		);
		if (validSamples.length === state.messages.size)
			samples.push(...validSamples);
	}
	// New Codex receipts accompany the legacy cumulative events. Use one ledger.
	if (state.codexRequests.size) {
		samples.splice(0, samples.length, ...state.codexRequests.values());
	}
	modelTurns = Math.max(modelTurns, state.codexRequestIds.size);
	if (samples.length && samples.length <= 10000)
		telemetry.usageSamples = samples;
	telemetry.shas = [
		...new Set(
			[
				...telemetry.finalMessage.matchAll(
					/(?:commit|sha|pushed)[: `*]+([a-f0-9]{40})\b/gi,
				),
			].map((m) => m[1]!.toLowerCase()),
		),
	].slice(0, 100);
	telemetry.workItems = [
		...new Set(
			[
				...telemetry.brief.matchAll(/Work(?:-Item)?[: ]+([a-f0-9-]{36})/gi),
				...telemetry.finalMessage.matchAll(
					/Work(?:-Item)?[: ]+([a-f0-9-]{36})/gi,
				),
			].map((m) => m[1]!),
		),
	].slice(0, 100);
	telemetry.finishedAt = state.completedAt;
	// A recorded turn completion is an executor outcome, not independent verification.
	if (state.completedAt && !telemetry.outcome) telemetry.outcome = "succeeded";
	return {
		sessionKey: state.sessionKey,
		cwd: state.cwd,
		source,
		telemetry,
		modelTurns: parser?.perMessageUsage ? state.messages.size : modelTurns,
	};
}
