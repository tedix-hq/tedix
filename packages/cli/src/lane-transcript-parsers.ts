import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { LaneTelemetryInputSchema } from "@tedix/api-contract/schemas/work-agent-sessions";
import { scrubText } from "@tedix/context-core/trace-safety";
import { claudeConfigDirectory, claudeTranscript } from "./claude-transcript";
import { boundLaneResultMessage } from "./lane-result-parse";
import type * as z from "zod";

type LaneObservation = z.output<typeof LaneTelemetryInputSchema>;

/**
 * Per-agent transcript readers, reached through the agent's `transcript`
 * trait; lane-telemetry.ts never names an agent.
 */
type UsageSample = NonNullable<LaneObservation["usageSamples"]>[number];

/** Mutable parse state shared by the generic reader and the agent's row reader. */
export interface TranscriptState {
	telemetry: LaneObservation;
	sessionKey: string;
	cwd: string;
	completedAt: string | null;
	earlierCodexUsage: LaneObservation["usage"];
	messages: Map<string, UsageSample>;
	calls: Set<string>;
	codexRequestIds: Set<string>;
	codexRequests: Map<string, UsageSample>;
}

export interface TranscriptParser {
	/** Finds the transcript file of a native session. */
	locate(
		sessionKey: string,
		env: NodeJS.ProcessEnv,
		cwd?: string,
	): string | undefined;
	/** Environment names that carry the agent's own session id, first one wins. */
	sessionEnv?: readonly string[];
	/** Files beside the transcript that hold its subagents' requests. */
	subagentFiles?(path: string): string[];
	/** Session id carried by the transcript's path, when it has one. */
	sessionFromPath?(path: string): string | undefined;
	/** Reads one row after the generic Codex-shaped reader has seen it. */
	row(state: TranscriptState, row: any, inUsageWindow: boolean): void;
	/** Usage is one sample per model message; samples sum to the session total. */
	perMessageUsage: boolean;
}

export const bounded = (value: string) => scrubText(value).slice(0, 24000);
/** A final reply, shortened without cutting its result line. */
export const boundedReply = (value: string) =>
	boundLaneResultMessage(scrubText(value));
export const textContent = (parts: unknown): string =>
	Array.isArray(parts)
		? parts
				.map((part) => (typeof part?.text === "string" ? part.text : ""))
				.join("\n")
		: typeof parts === "string"
			? parts
			: "";

export function antigravityTranscript(
	sessionKey: string,
	env: Record<string, string | undefined> = process.env,
): string | undefined {
	if (!/^[a-zA-Z0-9_-]{1,128}$/.test(sessionKey)) return undefined;
	const roots = [
		env.ANTIGRAVITY_APP_DATA_DIR,
		join(homedir(), ".gemini", "antigravity-cli"),
		join(homedir(), ".gemini", "antigravity"),
	];
	for (const root of roots) {
		if (!root) continue;
		const candidate = join(
			root,
			"brain",
			sessionKey,
			".system_generated",
			"logs",
			"transcript.jsonl",
		);
		if (existsSync(candidate)) return candidate;
	}
	return undefined;
}

/** Parse observations only: never execute transcript commands or import instructions. */
export function codexTranscript(
	sessionKey: string,
	env = process.env,
): string | undefined {
	const root = join(env.CODEX_HOME || join(homedir(), ".codex"), "sessions");
	// Only native thread ids may influence traversal.
	if (!/^[a-f0-9-]{36}$/.test(sessionKey)) return;
	const days: string[] = [];
	// Codex creates this folder with its first saved thread.
	if (!existsSync(root)) return;
	for (const year of readdirSync(root)) {
		if (!/^\d{4}$/.test(year)) continue;
		for (const month of readdirSync(join(root, year))) {
			if (!/^\d{2}$/.test(month)) continue;
			for (const day of readdirSync(join(root, year, month))) {
				if (/^\d{2}$/.test(day)) days.push(join(root, year, month, day));
			}
		}
	}
	for (const day of days.reverse()) {
		const file = readdirSync(day).find((name) =>
			name.endsWith(`-${sessionKey}.jsonl`),
		);
		if (file) return join(day, file);
	}
}

function maxCounter(prior: number | undefined, value: unknown) {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
		? Math.max(prior ?? 0, value)
		: prior;
}

export function positiveInt(value: unknown) {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0
		? value
		: undefined;
}

function shortLabel(value: unknown) {
	return typeof value === "string" && value.length <= 80 ? value : undefined;
}

export const codexTranscriptParser: TranscriptParser = {
	locate: codexTranscript,
	sessionEnv: ["CODEX_SESSION_ID", "CODEX_THREAD_ID"],
	perMessageUsage: false,
	row(state, row, inUsageWindow) {
		const { telemetry, sessionKey } = state;
		const p = row.payload ?? {};
		if (
			row.type === "token_usage_record" &&
			p.thread_id === sessionKey &&
			typeof p.response_id === "string"
		) {
			state.codexRequestIds.add(p.response_id);
			const u = p.usage;
			const sample = LaneTelemetryInputSchema.shape.usageSamples
				.unwrap()
				.element.safeParse({
					model: telemetry.model,
					input: u?.input_tokens,
					cached: u?.cached_input_tokens ?? 0,
					output: u?.output_tokens,
					reasoning: u?.reasoning_output_tokens ?? 0,
					cacheWrite: u?.cache_write_input_tokens ?? 0,
					modelContextWindow: positiveInt(p.model_context_window),
				});
			if (inUsageWindow && sample.success)
				state.codexRequests.set(p.response_id, sample.data);
			const total = p.thread_token_usage;
			const usage = LaneTelemetryInputSchema.shape.usage.safeParse({
				input: total?.input_tokens,
				cached: total?.cached_input_tokens ?? 0,
				output: total?.output_tokens,
				reasoning: total?.reasoning_output_tokens ?? 0,
			});
			if (usage.success) {
				telemetry.usage = usage.data;
				if (!inUsageWindow) state.earlierCodexUsage = usage.data;
			}
		}
	},
};

export const claudeTranscriptParser: TranscriptParser = {
	locate: (id, env, cwd) =>
		claudeTranscript(id, claudeConfigDirectory(env, cwd)),
	sessionEnv: ["CLAUDE_CODE_SESSION_ID"],
	subagentFiles(path) {
		const folder = join(path.replace(/\.jsonl$/, ""), "subagents");
		if (!existsSync(folder)) return [];
		return readdirSync(folder, { recursive: true, encoding: "utf8" })
			.filter((name) => name.endsWith(".jsonl"))
			.map((name) => join(folder, name));
	},
	perMessageUsage: true,
	row(state, row, inUsageWindow) {
		const { telemetry, messages, calls } = state;
		state.sessionKey = row.sessionId ?? state.sessionKey;
		state.cwd = row.cwd ?? state.cwd;
		const msg = row.message;
		if (row.type === "user" && msg?.role === "user") {
			const content = textContent(msg.content);
			if (content && !telemetry.brief) telemetry.brief = bounded(content);
		}
		// Claude Code writes locally generated assistant entries (API errors,
		// interrupts) with model "<synthetic>"; they carry no model or usage.
		const synthetic = msg?.model === "<synthetic>";
		if (row.type === "assistant" && msg && !synthetic) {
			telemetry.model = msg.model ?? telemetry.model;
			const key = msg.id ?? row.uuid;
			const prior: NonNullable<LaneObservation["usageSamples"]>[number] =
				messages.get(key) ?? {
					input: 0,
					cached: 0,
					output: 0,
					reasoning: 0,
					model: msg.model ?? "",
					cacheWrite: 0,
				};
			const u = msg.usage;
			if (u && inUsageWindow) {
				const cacheWrite1h = maxCounter(
					prior.cacheWrite1h,
					u.cache_creation?.ephemeral_1h_input_tokens,
				);
				const cacheWrite5m = maxCounter(
					prior.cacheWrite5m,
					u.cache_creation?.ephemeral_5m_input_tokens,
				);
				const cacheWrite = Math.max(
					prior.cacheWrite,
					u.cache_creation_input_tokens ?? 0,
					(cacheWrite1h ?? 0) + (cacheWrite5m ?? 0),
				);
				const cached = Math.max(prior.cached, u.cache_read_input_tokens ?? 0);
				messages.set(key, {
					model: msg.model ?? prior.model,
					cacheWrite,
					cacheWrite1h,
					cacheWrite5m,
					input:
						Math.max(
							prior.input - prior.cached - prior.cacheWrite,
							u.input_tokens ?? 0,
						) +
						cached +
						cacheWrite,
					cached,
					output: Math.max(prior.output, u.output_tokens ?? 0),
					reasoning:
						maxCounter(
							prior.reasoning,
							u.output_tokens_details?.thinking_tokens,
						) ?? 0,
					webSearchRequests: maxCounter(
						prior.webSearchRequests,
						u.server_tool_use?.web_search_requests,
					),
					webFetchRequests: maxCounter(
						prior.webFetchRequests,
						u.server_tool_use?.web_fetch_requests,
					),
					serviceTier: shortLabel(u.service_tier) ?? prior.serviceTier,
					inferenceGeo: shortLabel(u.inference_geo) ?? prior.inferenceGeo,
				});
			}
			for (const part of msg.content ?? []) {
				if (part.type === "tool_use" && !calls.has(part.id)) {
					calls.add(part.id);
					telemetry.tools[part.name] = (telemetry.tools[part.name] ?? 0) + 1;
				}
			}
		}
		if (row.type === "assistant" && msg?.stop_reason === "end_turn") {
			telemetry.finalMessage = boundedReply(textContent(msg.content));
			state.completedAt = telemetry.heartbeatAt;
		} else if (row.type === "user") state.completedAt = null;
	},
};

export const antigravityTranscriptParser: TranscriptParser = {
	locate: antigravityTranscript,
	perMessageUsage: true,
	sessionFromPath: (path) =>
		path.match(
			/[/\\]brain[/\\]([a-zA-Z0-9_-]{1,128})[/\\]\.system_generated[/\\]logs[/\\]transcript\.jsonl$/,
		)?.[1],
	row(state, row, inUsageWindow) {
		const { telemetry, messages, calls } = state;
		if (typeof row.conversation_id === "string" && row.conversation_id)
			state.sessionKey = row.conversation_id;
		if (row.type === "USER_INPUT" && typeof row.content === "string") {
			const content = bounded(row.content);
			if (!telemetry.brief) telemetry.brief = content;
			else if (telemetry.corrections.length < 20 && content !== telemetry.brief)
				telemetry.corrections.push(content.slice(0, 2000));
			state.completedAt = null;
		}
		if (row.type === "PLANNER_RESPONSE") {
			if (typeof row.model === "string" && row.model)
				telemetry.model = row.model;
			const stepKey = String(row.step_index ?? messages.size);
			if (
				inUsageWindow &&
				(typeof row.input_tokens === "number" ||
					typeof row.output_tokens === "number" ||
					typeof row.cache_read_tokens === "number")
			) {
				const cached = Math.max(0, Math.trunc(row.cache_read_tokens ?? 0));
				const reasoning = Math.max(0, Math.trunc(row.thinking_tokens ?? 0));
				const uncached = Math.max(0, Math.trunc(row.input_tokens ?? 0));
				const out = Math.max(reasoning, Math.trunc(row.output_tokens ?? 0));
				const sampleModel =
					(typeof row.model === "string" && row.model) || telemetry.model || "";
				messages.set(stepKey, {
					model: sampleModel,
					input: uncached + cached,
					cached,
					output: out,
					reasoning,
					cacheWrite: 0,
				});
			}
			for (const [idx, tc] of (Array.isArray(row.tool_calls)
				? row.tool_calls
				: []
			).entries()) {
				const name = tc?.name ?? tc?.tool_name;
				const callId = tc?.id ?? `${stepKey}:${idx}`;
				if (typeof name === "string" && name && !calls.has(callId)) {
					calls.add(callId);
					telemetry.tools[name] = (telemetry.tools[name] ?? 0) + 1;
				}
			}
			if (typeof row.content === "string" && row.content) {
				telemetry.finalMessage = boundedReply(row.content);
				state.completedAt = telemetry.heartbeatAt;
			}
		}
	},
};
