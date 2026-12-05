import { createReadStream, existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type * as z from "zod";
import { LaneTelemetryInputSchema } from "@tedix/api-contract/schemas/work-agent-sessions";
import { scrubText } from "@tedix/context-core/trace-safety";
import { claudeConfigDirectory, claudeTranscript } from "./claude-lane-thread";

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
const bounded = (value: string) => scrubText(value).slice(0, 24000);
const textContent = (parts: unknown): string =>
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

const transcriptReaders = {
	codex: codexTranscript,
	"claude-code": (id: string, env: NodeJS.ProcessEnv, cwd?: string) =>
		claudeTranscript(id, claudeConfigDirectory(env, cwd)),
	antigravity: antigravityTranscript,
};

export function laneTranscriptReader(executor: string) {
	if (!Object.hasOwn(transcriptReaders, executor)) return;
	const harness = executor as keyof typeof transcriptReaders;
	return { harness, locate: transcriptReaders[harness] };
}

export async function parseLaneTranscript(
	path: string,
	executor: "codex" | "claude-code" | "antigravity",
	usageSince?: number,
): Promise<ParsedLane> {
	const telemetry: LaneObservation = {
		executor,
		model: null,
		provider:
			executor === "codex"
				? "openai"
				: executor === "antigravity"
					? "google"
					: "anthropic",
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
	const brainMatch =
		executor === "antigravity"
			? path.match(
					/[/\\]brain[/\\]([a-zA-Z0-9_-]{1,128})[/\\]\.system_generated[/\\]logs[/\\]transcript\.jsonl$/,
				)
			: null;
	let sessionKey = brainMatch?.[1] ?? "",
		cwd = "",
		source = "",
		completedAt: string | null = null;
	let earlierCodexUsage: LaneObservation["usage"] = null;
	const messages = new Map<
		string,
		NonNullable<LaneObservation["usageSamples"]>[number]
	>();
	const samples: NonNullable<LaneObservation["usageSamples"]> = [];
	const calls = new Set<string>();
	const codexRequestIds = new Set<string>();
	const codexRequests = new Map<
		string,
		NonNullable<LaneObservation["usageSamples"]>[number]
	>();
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
			sessionKey = p.id ?? p.session_id ?? "";
			cwd = p.cwd ?? "";
			source = p.originator ?? p.source ?? "";
			telemetry.provider = p.model_provider ?? telemetry.provider;
		}
		if (row.type === "turn_context") {
			telemetry.model = p.model ?? telemetry.model;
			telemetry.reasoningEffort =
				p.effort ?? p.reasoning_effort ?? telemetry.reasoningEffort;
		}
		if (
			executor === "codex" &&
			row.type === "token_usage_record" &&
			p.thread_id === sessionKey &&
			typeof p.response_id === "string"
		) {
			codexRequestIds.add(p.response_id);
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
				codexRequests.set(p.response_id, sample.data);
			const total = p.thread_token_usage;
			const usage = LaneTelemetryInputSchema.shape.usage.safeParse({
				input: total?.input_tokens,
				cached: total?.cached_input_tokens ?? 0,
				output: total?.output_tokens,
				reasoning: total?.reasoning_output_tokens ?? 0,
			});
			if (usage.success) {
				telemetry.usage = usage.data;
				if (!inUsageWindow) earlierCodexUsage = usage.data;
			}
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
			if (!inUsageWindow) earlierCodexUsage = telemetry.usage;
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
				!calls.has(p.call_id ?? `${row.ordinal}`)
			) {
				calls.add(p.call_id ?? `${row.ordinal}`);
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
				completedAt = null;
				telemetry.outcome = null;
			}
			if (p.type === "task_complete") {
				completedAt = telemetry.heartbeatAt;
				telemetry.finalMessage = bounded(
					p.last_agent_message ?? telemetry.finalMessage,
				);
			}
			if (p.type === "turn_aborted") {
				completedAt = telemetry.heartbeatAt;
				telemetry.outcome = "stopped";
			}
		}
		if (executor === "claude-code") {
			sessionKey = row.sessionId ?? sessionKey;
			cwd = row.cwd ?? cwd;
			const msg = row.message;
			if (row.type === "user" && msg?.role === "user") {
				const content = textContent(msg.content);
				if (content && !telemetry.brief) telemetry.brief = bounded(content);
			}
			if (row.type === "assistant" && msg) {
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
				telemetry.finalMessage = bounded(textContent(msg.content));
				completedAt = telemetry.heartbeatAt;
			} else if (row.type === "user") completedAt = null;
		}
		if (executor === "antigravity") {
			if (typeof row.conversation_id === "string" && row.conversation_id)
				sessionKey = row.conversation_id;
			if (row.type === "USER_INPUT" && typeof row.content === "string") {
				const content = bounded(row.content);
				if (!telemetry.brief) telemetry.brief = content;
				else if (
					telemetry.corrections.length < 20 &&
					content !== telemetry.brief
				)
					telemetry.corrections.push(content.slice(0, 2000));
				completedAt = null;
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
						(typeof row.model === "string" && row.model) ||
						telemetry.model ||
						"";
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
					telemetry.finalMessage = bounded(row.content);
					completedAt = telemetry.heartbeatAt;
				}
			}
		}
	}
	if (!sessionKey || !telemetry.startedAt)
		throw new Error("Transcript has no session identity or timestamps");
	if (earlierCodexUsage && telemetry.usage) {
		const usage = {
			input: telemetry.usage.input - earlierCodexUsage.input,
			cached: telemetry.usage.cached - earlierCodexUsage.cached,
			output: telemetry.usage.output - earlierCodexUsage.output,
			reasoning: telemetry.usage.reasoning - earlierCodexUsage.reasoning,
		};
		telemetry.usage =
			usage.input || usage.output
				? (LaneTelemetryInputSchema.shape.usage.safeParse(usage).data ?? null)
				: null;
	}
	if (
		(executor === "claude-code" || executor === "antigravity") &&
		messages.size
	)
		telemetry.usage = [...messages.values()].reduce(
			(total, u) => ({
				input: total.input + u.input,
				cached: total.cached + u.cached,
				output: total.output + u.output,
				reasoning: total.reasoning + u.reasoning,
			}),
			{ input: 0, cached: 0, output: 0, reasoning: 0 },
		);
	if (executor === "claude-code" || executor === "antigravity") {
		const validSamples = [...messages.values()].filter(
			(m) => m.model.length > 0,
		);
		if (validSamples.length === messages.size) samples.push(...validSamples);
	}
	// New Codex receipts accompany the legacy cumulative events. Use one ledger.
	if (codexRequests.size) {
		samples.splice(0, samples.length, ...codexRequests.values());
	}
	modelTurns = Math.max(modelTurns, codexRequestIds.size);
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
	telemetry.finishedAt = completedAt;
	// A recorded turn completion is an executor outcome, not independent verification.
	if (completedAt && !telemetry.outcome) telemetry.outcome = "succeeded";
	return {
		sessionKey,
		cwd,
		source,
		telemetry,
		modelTurns:
			executor === "claude-code" || executor === "antigravity"
				? messages.size
				: modelTurns,
	};
}

function maxCounter(prior: number | undefined, value: unknown) {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
		? Math.max(prior ?? 0, value)
		: prior;
}

function positiveInt(value: unknown) {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0
		? value
		: undefined;
}

function shortLabel(value: unknown) {
	return typeof value === "string" && value.length <= 80 ? value : undefined;
}
