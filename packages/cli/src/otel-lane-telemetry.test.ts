import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { LaneTelemetryInputSchema } from "@tedix/api-contract/schemas/work-agent-sessions";
import { runLaneProcess } from "./lane-run";
import type { LaneObservation } from "./lane-telemetry";
import {
	parseOtlpLaneExport,
	startLoopbackOtlpServer,
} from "./otel-lane-telemetry";

const kv = (key: string, value: string | number) => ({
	key,
	value:
		typeof value === "string"
			? { stringValue: value }
			: { intValue: String(value) },
});

describe("OpenTelemetry GenAI & harness OTLP lane telemetry", () => {
	it("normalizes OTel GenAI spans and execute_tool spans into LaneTelemetryInputSchema samples", () => {
		const snapshot = parseOtlpLaneExport({
			resourceSpans: [
				{
					resource: {
						attributes: [kv("gen_ai.provider.name", "anthropic")],
					},
					scopeSpans: [
						{
							spans: [
								{
									spanId: "span-1",
									name: "chat claude-opus-5-5",
									attributes: [
										kv("gen_ai.operation.name", "chat"),
										kv("gen_ai.response.model", "claude-opus-5-5"),
										kv("gen_ai.usage.input_tokens", 50),
										kv("gen_ai.usage.cache_read.input_tokens", 400),
										kv("gen_ai.usage.cache_creation.input_tokens", 100),
										kv("gen_ai.usage.output_tokens", 80),
									],
								},
								{
									spanId: "span-2",
									name: "execute_tool Bash",
									attributes: [
										kv("gen_ai.operation.name", "execute_tool"),
										kv("gen_ai.tool.name", "Bash"),
										kv("gen_ai.tool.call.id", "call-1"),
									],
								},
								{
									spanId: "span-2-dup",
									name: "execute_tool Bash",
									attributes: [
										kv("gen_ai.operation.name", "execute_tool"),
										kv("gen_ai.tool.name", "Bash"),
										kv("gen_ai.tool.call.id", "call-1"),
									],
								},
							],
						},
					],
				},
			],
		});

		expect(snapshot).toEqual({
			model: "claude-opus-5-5",
			provider: "anthropic",
			tools: { Bash: 1 },
			turns: 1,
			usage: { input: 550, cached: 400, output: 80, reasoning: 0 },
			usageSamples: [
				{
					model: "claude-opus-5-5",
					input: 550,
					cached: 400,
					cacheWrite: 100,
					output: 80,
					reasoning: 0,
				},
			],
		});
		expect(
			LaneTelemetryInputSchema.shape.usage.safeParse(snapshot.usage).success,
		).toBe(true);
	});

	it("normalizes Claude Code and Codex OTLP log records without double-counting cached subsets", () => {
		const codex = parseOtlpLaneExport({
			resourceLogs: [
				{
					scopeLogs: [
						{
							logRecords: [
								{
									timeUnixNano: "100",
									attributes: [
										kv("event.name", "codex.sse_event"),
										kv("event.kind", "response.completed"),
										kv("response_id", "resp-1"),
										kv("model", "gpt-6.2-sol"),
										kv("input_tokens", 1000),
										kv("cached_input_tokens", 900),
										kv("output_tokens", 120),
										kv("reasoning_output_tokens", 40),
									],
								},
								{
									timeUnixNano: "101",
									attributes: [
										kv("event.name", "codex.tool_result"),
										kv("tool_name", "exec"),
										kv("call_id", "tc-1"),
									],
								},
							],
						},
					],
				},
			],
		});
		expect(codex.usage).toEqual({
			input: 1000,
			cached: 900,
			output: 120,
			reasoning: 40,
		});
		expect(codex.tools).toEqual({ exec: 1 });

		const claude = parseOtlpLaneExport({
			resourceLogs: [
				{
					scopeLogs: [
						{
							logRecords: [
								{
									timeUnixNano: "200",
									body: { stringValue: "claude_code.api_request" },
									attributes: [
										kv("model", "claude-sonnet-5-5"),
										kv("input_tokens", 10),
										kv("cache_read_tokens", 500),
										kv("cache_creation_tokens", 50),
										kv("output_tokens", 60),
									],
								},
							],
						},
					],
				},
			],
		});
		expect(claude.usage).toEqual({
			input: 560,
			cached: 500,
			output: 60,
			reasoning: 0,
		});
	});

	it("authenticates loopback OTLP HTTP/JSON exports and supports gzip", async () => {
		const server = await startLoopbackOtlpServer("fallback-model");
		try {
			const unauth = await fetch(`${server.endpoint}/v1/traces`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: "{}",
			});
			expect(unauth.status).toBe(401);

			const [headerName, headerVal] =
				server.env.OTEL_EXPORTER_OTLP_HEADERS!.split("=");
			const gzBody = gzipSync(
				Buffer.from(
					JSON.stringify({
						resourceMetrics: [
							{
								scopeMetrics: [
									{
										metrics: [
											{
												name: "gen_ai.client.token.usage",
												sum: {
													aggregationTemporality: 1,
													dataPoints: [
														{
															asInt: "30",
															attributes: [
																kv("gen_ai.token.type", "input"),
																kv("gen_ai.request.model", "gpt-6.1-sol"),
															],
														},
														{
															asInt: "200",
															attributes: [
																kv("gen_ai.token.type", "cache_read"),
															],
														},
														{
															asInt: "45",
															attributes: [kv("gen_ai.token.type", "output")],
														},
													],
												},
											},
										],
									},
								],
							},
						],
					}),
				),
			);
			const ok = await fetch(`${server.endpoint}/v1/metrics`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					"content-encoding": "gzip",
					[headerName!]: headerVal!,
				},
				body: gzBody,
			});
			expect(ok.status).toBe(200);
			expect(server.snapshot().usage).toEqual({
				input: 230,
				cached: 200,
				output: 45,
				reasoning: 0,
			});
		} finally {
			await server.close();
		}
	});

	it("collects OTLP HTTP/JSON telemetry from a configured lane child process", async () => {
		const dir = mkdtempSync(join(tmpdir(), "otel-lane-e2e-"));
		const brief = join(dir, "brief.txt");
		writeFileSync(brief, "Run configured OTel agent");
		let captured: LaneObservation | undefined;
		try {
			const code = await runLaneProcess(
				[
					"run",
					"--executor",
					"local-custom-otel",
					"--brief",
					brief,
					"--project",
					"170d62e5-ad7d-400c-b895-c4311827b122",
					"--work-item",
					"040633e3-5832-4aa6-a53b-4addffd6afb4",
					"--",
					process.execPath,
					"-e",
					`
					const [k, v] = process.env.OTEL_EXPORTER_OTLP_HEADERS.split("=");
					await fetch(process.env.OTEL_EXPORTER_OTLP_ENDPOINT + "/v1/traces", {
						method: "POST",
						headers: { "content-type": "application/json", [k]: v },
						body: JSON.stringify({
							resourceSpans: [{
								resource: { attributes: [{ key: "gen_ai.provider.name", value: { stringValue: "openai" } }] },
								scopeSpans: [{
									spans: [{
										spanId: "s1",
										name: "chat",
										attributes: [
											{ key: "gen_ai.response.model", value: { stringValue: "gpt-6.2-sol" } },
											{ key: "gen_ai.usage.input_tokens", value: { intValue: "1200" } },
											{ key: "gen_ai.usage.cache_read.input_tokens", value: { intValue: "1000" } },
											{ key: "gen_ai.usage.output_tokens", value: { intValue: "90" } },
											{ key: "gen_ai.usage.reasoning_tokens", value: { intValue: "30" } },
											{ key: "gen_ai.tool.name", value: { stringValue: "search_docs" } }
										]
									}]
								}]
							}]
						})
					});
					console.log("Done via OTel");
					`,
				],
				{
					admitted: true,
					sessionKey: "session-1",
					agentIdentity: {
						session: "local-custom-otel:session-1",
						principal: "test-principal",
					},
					configured: {
						storeDir: dir,
						provider: "custom",
						renewCredential: async () => {},
					},
					report: async () => ({}),
					onTelemetry: (obs) => {
						captured = obs;
					},
				},
			);
			expect(code).toBe(0);
			expect(captured?.model).toBe("gpt-6.2-sol");
			expect(captured?.provider).toBe("openai");
			expect(captured?.tools).toEqual({ search_docs: 1 });
			expect(captured?.usage).toEqual({
				input: 1200,
				cached: 1000,
				output: 90,
				reasoning: 30,
			});
			expect(captured?.usageSamples).toEqual([
				{
					model: "gpt-6.2-sol",
					input: 1200,
					cached: 1000,
					cacheWrite: 0,
					output: 90,
					reasoning: 30,
				},
			]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
