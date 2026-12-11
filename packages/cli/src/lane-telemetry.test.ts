import { describe, expect, it } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseLaneTranscript } from "./lane-telemetry";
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
	it("keeps the real Claude model when Claude Code appends a synthetic entry", async () => {
		const assistant = (id: string, model: string, output: number) => ({
			type: "assistant",
			sessionId: "example-session",
			cwd: "/fictional/repo",
			uuid: id,
			message: {
				id,
				role: "assistant",
				model,
				content: [{ type: "text", text: "done" }],
				usage: { input_tokens: 10, output_tokens: output },
			},
		});
		const { telemetry } = await transcript(
			[
				assistant("msg_1", "claude-opus-5-5", 20),
				assistant("msg_2", "<synthetic>", 0),
			],
			"claude-code",
		);
		expect(telemetry.model).toBe("claude-opus-5-5");
		expect(telemetry.usageSamples?.map((sample) => sample.model)).toEqual([
			"claude-opus-5-5",
		]);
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
