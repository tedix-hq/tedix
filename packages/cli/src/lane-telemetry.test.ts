import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	parseAtifTelemetry,
	parseAtifUsage,
	parseLaneTranscript,
} from "./lane-telemetry";
import { LaneTelemetryInputSchema } from "@tedix/api-contract/schemas/work-agent-sessions";

async function transcript(
	rows: unknown[],
	executor: "codex" | "claude-code" = "codex",
	usageSince?: number,
) {
	const dir = mkdtempSync(join(tmpdir(), "lane-test-")),
		path = join(dir, "session.jsonl");
	writeFileSync(
		path,
		rows
			.map((row) =>
				JSON.stringify({
					timestamp: "2026-10-17T10:00:00Z",
					...(row as object),
				}),
			)
			.join("\n") + "\n{partial",
	);
	try {
		return await parseLaneTranscript(path, executor, usageSince);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}
const meta = {
	type: "session_meta",
	payload: {
		id: "example-session",
		cwd: "/fictional/repo",
		originator: "codex_exec",
	},
};
it("retains reported ATIF totals and distinguishes absent usage from zero", () => {
	expect(
		parseAtifUsage({
			total_prompt_tokens: 120,
			total_completion_tokens: 30,
			total_cached_tokens: 20,
		}),
	).toEqual({ input: 120, output: 30, cached: 20, reasoning: 0 });
	expect(parseAtifUsage(undefined)).toBeNull();
	expect(
		parseAtifUsage({ total_prompt_tokens: 0, total_completion_tokens: 0 }),
	).toEqual({ input: 0, output: 0, cached: 0, reasoning: 0 });
});
it("retains ATIF request sizes and model overrides for tiered pricing", () => {
	const trajectory = {
		agent: { model_name: "default-model" },
		steps: [
			{ source: "user" },
			{
				source: "agent",
				metrics: {
					prompt_tokens: 90,
					completion_tokens: 10,
					cached_tokens: 80,
				},
			},
			{
				source: "agent",
				model_name: "other-model",
				metrics: { prompt_tokens: 100, completion_tokens: 20 },
			},
		],
	};
	expect(parseAtifTelemetry(trajectory, null)).toEqual({
		usage: { input: 190, output: 30, cached: 80, reasoning: 0 },
		usageSamples: [
			{
				model: "default-model",
				input: 90,
				output: 10,
				cached: 80,
				reasoning: 0,
				cacheWrite: 0,
			},
			{
				model: "other-model",
				input: 100,
				output: 20,
				cached: 0,
				reasoning: 0,
				cacheWrite: 0,
			},
		],
	});
	const final_metrics = {
		total_prompt_tokens: 300,
		total_completion_tokens: 50,
	};
	expect(
		parseAtifTelemetry(
			{ ...trajectory, final_metrics, steps: [{ source: "agent" }] },
			null,
		),
	).toEqual({
		usage: { input: 300, output: 50, cached: 0, reasoning: 0 },
	});
});
const tokens = (input: number) => ({
	type: "event_msg",
	payload: {
		type: "token_count",
		info: {
			total_token_usage: {
				input_tokens: input,
				cached_input_tokens: 20,
				output_tokens: 30,
				reasoning_output_tokens: 10,
				total_tokens: input + 30,
			},
		},
	},
});
describe("lane transcript observations", () => {
	it("excludes earlier Attempt usage when a Codex thread is reused", async () => {
		const laterAt = "2026-10-17T10:02:00Z";
		const later = tokens(150);
		const result = await transcript(
			[
				meta,
				{ type: "turn_context", payload: { model: "example-model" } },
				tokens(100),
				{
					...later,
					timestamp: laterAt,
					payload: {
						...later.payload,
						info: {
							...later.payload.info,
							last_token_usage: { input_tokens: 50, output_tokens: 0 },
						},
					},
				},
			],
			"codex",
			Date.parse("2026-10-17T10:01:00Z"),
		);
		expect(result.telemetry.usage).toEqual({
			input: 50,
			cached: 0,
			output: 0,
			reasoning: 0,
		});
		expect(result.telemetry.usageSamples).toHaveLength(1);
	});
	it("uses the last cumulative usage, deduplicates calls and preserves unknown completion", async () => {
		const call = {
			type: "response_item",
			payload: {
				type: "function_call",
				name: "exec_command",
				call_id: "call-one",
			},
		};
		const parsed = await transcript([
			meta,
			{
				type: "turn_context",
				payload: { model: "example-model", effort: "medium" },
			},
			tokens(100),
			call,
			call,
			tokens(150),
		]);
		expect(parsed.telemetry.usage).toEqual({
			input: 150,
			cached: 20,
			output: 30,
			reasoning: 10,
		});
		expect(parsed.telemetry.tools).toEqual({ exec_command: 1 });
		expect(parsed.telemetry.finishedAt).toBeNull();
		expect(parsed.telemetry.outcome).toBeNull();
		expect(LaneTelemetryInputSchema.safeParse(parsed.telemetry).success).toBe(
			true,
		);
	});
	it("keeps a stopped turn stopped, and resets outcome when another turn starts", async () => {
		const stopped = { type: "event_msg", payload: { type: "turn_aborted" } };
		expect((await transcript([meta, stopped])).telemetry.outcome).toBe(
			"stopped",
		);
		expect(
			(
				await transcript([
					meta,
					stopped,
					{ type: "event_msg", payload: { type: "task_started" } },
				])
			).telemetry.outcome,
		).toBeNull();
	});
	it("does not count duplicated user envelopes as corrections", async () => {
		const parsed = await transcript([
			meta,
			{
				type: "response_item",
				payload: {
					type: "message",
					role: "user",
					content: [{ text: "Fix the fictional test" }],
				},
			},
			{
				type: "event_msg",
				payload: { type: "user_message", message: "Fix the fictional test" },
			},
			{
				type: "event_msg",
				payload: { type: "user_message", message: "Use the existing query" },
			},
			{
				type: "event_msg",
				payload: { type: "task_complete", last_agent_message: "Fixed" },
			},
		]);
		expect(parsed.telemetry.corrections).toEqual(["Use the existing query"]);
		expect(parsed.telemetry.finalMessage).toBe("Fixed");
	});
	it("combines Claude message fragments once and counts each tool id once", async () => {
		const msg = {
			id: "m1",
			model: "fictional-model",
			content: [{ type: "tool_use", id: "t1", name: "Read" }],
			usage: {
				input_tokens: 5,
				cache_read_input_tokens: 10,
				output_tokens: 2,
				cache_creation: {
					ephemeral_1h_input_tokens: 3,
					ephemeral_5m_input_tokens: 2,
				},
				server_tool_use: { web_search_requests: 1, web_fetch_requests: 2 },
				service_tier: "standard",
				inference_geo: "global",
			},
		};
		const parsed = await transcript(
			[
				{ type: "assistant", sessionId: "claude-example", message: msg },
				{
					type: "assistant",
					sessionId: "claude-example",
					message: {
						...msg,
						content: [
							...msg.content,
							{ type: "tool_use", id: "t2", name: "Bash" },
						],
						usage: {
							output_tokens: 7,
							output_tokens_details: { thinking_tokens: 4 },
						},
					},
				},
			],
			"claude-code",
		);
		expect(parsed.telemetry.usage).toEqual({
			input: 20,
			cached: 10,
			output: 7,
			reasoning: 4,
		});
		expect(parsed.telemetry.usageSamples).toEqual([
			expect.objectContaining({
				cacheWrite: 5,
				cacheWrite1h: 3,
				cacheWrite5m: 2,
				webSearchRequests: 1,
				webFetchRequests: 2,
				serviceTier: "standard",
				inferenceGeo: "global",
			}),
		]);
		expect(parsed.telemetry.tools).toEqual({ Read: 1, Bash: 1 });
	});
	it("rejects token partitions that would double-count or under-price usage", async () => {
		const { telemetry } = await transcript([meta, tokens(100)]);
		expect(
			LaneTelemetryInputSchema.safeParse({
				...telemetry,
				usage: { input: 1, cached: 2, output: 1, reasoning: 0 },
			}).success,
		).toBe(false);
	});
});

it("deduplicates cumulative events while retaining every request for context-tier pricing", async () => {
	const usage = {
		input_tokens: 100,
		cached_input_tokens: 80,
		output_tokens: 10,
		reasoning_output_tokens: 5,
	};
	const event = (times: number) => ({
		type: "event_msg",
		payload: {
			type: "token_count",
			info: {
				last_token_usage: usage,
				total_token_usage: Object.fromEntries(
					Object.entries(usage).map(([k, v]) => [k, v * times]),
				),
			},
		},
	});
	const parsed = await transcript([
		meta,
		{ type: "turn_context", payload: { model: "fictional-model" } },
		event(1),
		event(1),
		event(2),
	]);
	expect(parsed.telemetry.usageSamples).toEqual(
		Array(2).fill({
			model: "fictional-model",
			input: 100,
			cached: 80,
			output: 10,
			reasoning: 5,
			cacheWrite: 0,
		}),
	);
});

it.each([false, true])(
	"reads Codex request receipts without double-counting legacy events (legacy: %s)",
	async (legacy) => {
		const usage = {
			input_tokens: 100,
			cached_input_tokens: 80,
			cache_write_input_tokens: 5,
			output_tokens: 10,
			reasoning_output_tokens: 5,
		};
		const receipt = (n: number, thread = "example-session") => ({
			type: "token_usage_record",
			payload: {
				thread_id: thread,
				response_id: `response-${n}`,
				usage,
				thread_token_usage: Object.fromEntries(
					Object.entries(usage).map(([k, v]) => [k, v * n]),
				),
			},
		});
		const old = (n: number) => ({
			type: "event_msg",
			payload: {
				type: "token_count",
				info: {
					last_token_usage: usage,
					total_token_usage: receipt(n).payload.thread_token_usage,
				},
			},
		});
		const parsed = await transcript([
			meta,
			{ type: "turn_context", payload: { model: "fictional-model" } },
			receipt(1),
			...(legacy ? [old(1)] : []),
			receipt(1),
			receipt(2),
			...(legacy ? [old(2)] : []),
			receipt(99, "another-session"),
		]);
		expect(parsed.telemetry.usage).toEqual({
			input: 200,
			cached: 160,
			output: 20,
			reasoning: 10,
		});
		expect(parsed.modelTurns).toBe(2);
		expect(parsed.telemetry.usageSamples).toEqual(
			Array(2).fill({
				model: "fictional-model",
				input: 100,
				cached: 80,
				output: 10,
				reasoning: 5,
				cacheWrite: 5,
			}),
		);
	},
);

it("parses Antigravity brain transcripts into per-step usageSamples with cached input included in totals", async () => {
	const dir = mkdtempSync(join(tmpdir(), "agy-lane-test-"));
	const logDir = join(dir, "brain", "conv-123", ".system_generated", "logs");
	mkdirSync(logDir, { recursive: true });
	const logPath = join(logDir, "transcript.jsonl");
	writeFileSync(
		logPath,
		[
			JSON.stringify({
				step_index: 0,
				type: "USER_INPUT",
				created_at: "2026-12-02T10:00:00Z",
				content:
					"Inspect telemetry for Work: 040633e3-5832-4aa6-a53b-4addffd6afb4",
			}),
			JSON.stringify({
				step_index: 1,
				type: "PLANNER_RESPONSE",
				created_at: "2026-12-02T10:00:05Z",
				model: "gemini-4-carbon-medium",
				input_tokens: 400,
				cache_read_tokens: 5000,
				output_tokens: 120,
				thinking_tokens: 30,
				tool_calls: [{ name: "read_file", id: "tc-1" }],
			}),
			JSON.stringify({
				step_index: 2,
				type: "PLANNER_RESPONSE",
				created_at: "2026-12-02T10:00:12Z",
				model: "gemini-4-carbon-medium",
				input_tokens: 100,
				cache_read_tokens: 5400,
				output_tokens: 80,
				content: "All checks passed.",
			}),
		].join("\n") + "\n",
	);
	try {
		const parsed = await parseLaneTranscript(logPath, "antigravity");
		expect(parsed.sessionKey).toBe("conv-123");
		expect(parsed.modelTurns).toBe(2);
		expect(parsed.telemetry.provider).toBe("google");
		expect(parsed.telemetry.model).toBe("gemini-4-carbon-medium");
		expect(parsed.telemetry.tools).toEqual({ read_file: 1 });
		expect(parsed.telemetry.usage).toEqual({
			input: 10900,
			cached: 10400,
			output: 200,
			reasoning: 30,
		});
		expect(parsed.telemetry.usageSamples).toEqual([
			{
				model: "gemini-4-carbon-medium",
				input: 5400,
				cached: 5000,
				output: 120,
				reasoning: 30,
				cacheWrite: 0,
			},
			{
				model: "gemini-4-carbon-medium",
				input: 5500,
				cached: 5400,
				output: 80,
				reasoning: 0,
				cacheWrite: 0,
			},
		]);
		expect(LaneTelemetryInputSchema.safeParse(parsed.telemetry).success).toBe(
			true,
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
