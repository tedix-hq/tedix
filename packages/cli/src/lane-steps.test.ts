import { describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recordDevinLaneStep } from "./hooks/devin-permission";
import { runStepToolMissing } from "./lane-heartbeat";
import {
	createRunStepLog,
	laneAgentSteps,
	RunStepsUnavailableError,
	type RunMessage,
} from "./lane-steps";
import { tediRuntimeEventToStepRecord } from "./tedi-lane-turn";

describe("run step summaries", () => {
	it("summarises Codex items without their output", () => {
		const completed = (item: Record<string, unknown>) =>
			laneAgentSteps("codex", { type: "item.completed", item });
		expect(
			completed({ type: "agent_message", text: "x".repeat(900) })[0],
		).toEqual({ kind: "message", text: "x".repeat(500) });
		expect(
			completed({
				type: "command_execution",
				command: `bun test ${"a".repeat(400)}`,
				aggregated_output: "private file contents",
				exit_code: 1,
			}),
		).toEqual([
			{
				kind: "command",
				text: `${`bun test ${"a".repeat(400)}`.slice(0, 300)} (exit 1)`,
			},
		]);
		expect(
			completed({
				type: "file_change",
				changes: [
					{ path: "src/a.ts", kind: "update", diff: "private" },
					{ path: "src/b.ts", kind: "add" },
				],
			}),
		).toEqual([{ kind: "file_change", text: "src/a.ts, src/b.ts" }]);
		expect(
			completed({
				type: "mcp_tool_call",
				server: "tedix",
				tool: "list_work_items",
				arguments: { secret: "private" },
				result: { rows: ["private"] },
			}),
		).toEqual([{ kind: "tool", text: "tedix.list_work_items" }]);
		expect(completed({ type: "error", message: "Model overloaded" })).toEqual([
			{ kind: "error", text: "Model overloaded" },
		]);
		expect(laneAgentSteps("codex", { type: "error", message: "Lost" })).toEqual(
			[{ kind: "error", text: "Lost" }],
		);
		// Shapes this runner does not know produce nothing.
		expect(completed({ type: "hologram", text: "new" })).toEqual([]);
		expect(laneAgentSteps("codex", { type: "item.started", item: {} })).toEqual(
			[],
		);
		expect(laneAgentSteps("codex", "noise")).toEqual([]);
	});

	it("summarises Claude messages and tool calls without tool results", () => {
		expect(
			laneAgentSteps("claude-code", {
				type: "assistant",
				message: {
					content: [
						{ type: "thinking", thinking: "private reasoning" },
						{ type: "text", text: "Reading the guide." },
						{
							type: "tool_use",
							name: "Bash",
							input: { command: "git status" },
						},
						{
							type: "tool_use",
							name: "Write",
							input: { file_path: "a.ts", content: "private file contents" },
						},
					],
				},
			}),
		).toEqual([
			{ kind: "message", text: "Reading the guide." },
			{ kind: "tool", text: "Bash: git status" },
			{ kind: "tool", text: "Write" },
		]);
		expect(
			laneAgentSteps("claude-code", {
				type: "user",
				message: {
					content: [{ type: "tool_result", content: "private output" }],
				},
			}),
		).toEqual([]);
		expect(
			laneAgentSteps("claude-code", {
				type: "result",
				is_error: true,
				result: "Credit balance is too low",
			}),
		).toEqual([{ kind: "error", text: "Credit balance is too low" }]);
		expect(
			laneAgentSteps("claude-code", { type: "result", is_error: false }),
		).toEqual([]);
	});

	it("summarises OpenCode messages, tools, commands, file changes and errors without output", () => {
		expect(
			laneAgentSteps("opencode", {
				type: "text",
				part: { text: "Checking the diff." },
			}),
		).toEqual([{ kind: "message", text: "Checking the diff." }]);
		expect(
			laneAgentSteps("opencode", {
				type: "tool_use",
				part: {
					tool: "bash",
					state: {
						status: "completed",
						input: { command: "bun test" },
						output: "private stdout",
						metadata: { exit: 0 },
					},
				},
			}),
		).toEqual([{ kind: "command", text: "bun test (exit 0)" }]);
		expect(
			laneAgentSteps("opencode", {
				type: "tool_use",
				part: {
					tool: "edit",
					state: {
						status: "completed",
						input: { filePath: "src/app.ts", newString: "private file body" },
						output: "private diff",
					},
				},
			}),
		).toEqual([{ kind: "file_change", text: "src/app.ts" }]);
		expect(
			laneAgentSteps("opencode", {
				type: "tool_use",
				part: {
					tool: "read",
					state: {
						status: "completed",
						input: { path: "README.md" },
						output: "private file contents",
					},
				},
			}),
		).toEqual([{ kind: "tool", text: "read: README.md" }]);
		expect(
			laneAgentSteps("opencode", {
				type: "tool_use",
				part: {
					tool: "tedix.list_work_items",
					state: {
						status: "error",
						input: { secret: "private" },
						error: "Request denied",
					},
				},
			}),
		).toEqual([
			{ kind: "tool", text: "tedix.list_work_items" },
			{ kind: "error", text: "Request denied" },
		]);
		expect(
			laneAgentSteps("opencode", {
				type: "error",
				error: { message: "429 rate limit" },
			}),
		).toEqual([{ kind: "error", text: "429 rate limit" }]);
	});

	it("summarises Devin live tool events and ATIF steps without file contents or output", () => {
		expect(
			laneAgentSteps("devin", {
				type: "tool_use",
				tool_name: "exec",
				tool_input: { command: "git status" },
			}),
		).toEqual([{ kind: "command", text: "git status" }]);
		expect(
			laneAgentSteps("devin", {
				type: "tool_use",
				tool_name: "edit",
				tool_input: { file_path: "src/index.ts", content: "private" },
			}),
		).toEqual([{ kind: "file_change", text: "src/index.ts" }]);
		expect(
			laneAgentSteps("devin", {
				type: "tool_use",
				tool_name: "exec",
				tool_input: { command: "curl https://example.test" },
				blocked: "Command is outside the lane exec scope",
			}),
		).toEqual([
			{ kind: "command", text: "curl https://example.test" },
			{
				kind: "error",
				text: "Blocked exec: Command is outside the lane exec scope",
			},
		]);
		expect(
			laneAgentSteps("devin", {
				source: "agent",
				message: "Updated the schema.",
				tool_calls: [
					{ function_name: "read", arguments: { path: "a.ts" } },
					{
						function_name: "write",
						arguments: { path: "b.ts", content: "secret" },
					},
				],
			}),
		).toEqual([
			{ kind: "message", text: "Updated the schema." },
			{ kind: "tool", text: "read: a.ts" },
			{ kind: "file_change", text: "b.ts" },
		]);
	});

	it("summarises tedi runtime events without tool output or file contents", () => {
		expect(
			laneAgentSteps("tedi", {
				type: "tool.started",
				name: "machine_exec",
				command: "bun run type-check",
			}),
		).toEqual([{ kind: "command", text: "bun run type-check" }]);
		expect(
			laneAgentSteps("tedi", {
				type: "tool.started",
				name: "write_file",
				path: "src/a.ts",
			}),
		).toEqual([{ kind: "file_change", text: "src/a.ts" }]);
		expect(
			laneAgentSteps("tedi", {
				type: "tool.started",
				name: "read_file",
				path: "src/a.ts",
			}),
		).toEqual([{ kind: "tool", text: "read_file: src/a.ts" }]);
		expect(
			laneAgentSteps("tedi", {
				type: "tool.failed",
				name: "machine_exec",
				error: "Permission denied",
			}),
		).toEqual([{ kind: "error", text: "machine_exec: Permission denied" }]);
		expect(
			laneAgentSteps("tedi", {
				type: "message.completed",
				text: "Finished checking the branch.",
			}),
		).toEqual([{ kind: "message", text: "Finished checking the branch." }]);
	});

	it("summarises Antigravity and Cursor events without tool output or file contents", () => {
		expect(
			laneAgentSteps("antigravity", {
				event: "step",
				step: {
					step_index: 1,
					step_type: "tool",
					tool_name: "run_command",
					tool_info: { CommandLine: "bun test", output: "private output" },
				},
			}),
		).toEqual([{ kind: "command", text: "bun test" }]);
		expect(
			laneAgentSteps("antigravity", {
				event: "step",
				step: {
					step_index: 2,
					step_type: "tool",
					tool_name: "edit_file",
					tool_info: { Path: "src/app.ts", Replacement: "secret" },
				},
			}),
		).toEqual([{ kind: "file_change", text: "src/app.ts" }]);
		expect(
			laneAgentSteps("antigravity", {
				event: "result",
				result: { status: "SUCCESS", response: "All done." },
			}),
		).toEqual([{ kind: "message", text: "All done." }]);
		expect(
			laneAgentSteps("cursor", {
				type: "tool_call",
				name: "run_terminal_cmd",
				input: { command: "git status", stdout: "private" },
			}),
		).toEqual([{ kind: "command", text: "git status" }]);
		expect(
			laneAgentSteps("cursor", {
				type: "assistant",
				message: {
					content: [
						{ type: "text", text: "Updating file." },
						{
							type: "tool_use",
							name: "edit_file",
							input: { path: "src/index.ts", contents: "private" },
						},
					],
				},
			}),
		).toEqual([
			{ kind: "message", text: "Updating file." },
			{ kind: "file_change", text: "src/index.ts" },
		]);
	});

	it("masks secret shapes in step text across all supported harnesses", () => {
		const secret = `ghp_${"A1b2".repeat(9)}`;
		for (const [executor, event] of [
			[
				"codex",
				{
					type: "item.completed",
					item: {
						type: "command_execution",
						command: `curl -H "Authorization: Bearer ${secret}" https://example.test`,
						exit_code: 0,
					},
				},
			],
			[
				"opencode",
				{
					type: "tool_use",
					part: {
						tool: "bash",
						state: {
							status: "running",
							input: {
								command: `curl -H "Authorization: Bearer ${secret}" https://example.test`,
							},
						},
					},
				},
			],
			[
				"devin",
				{
					type: "tool_use",
					tool_name: "exec",
					tool_input: {
						command: `curl -H "Authorization: Bearer ${secret}" https://example.test`,
					},
				},
			],
			[
				"tedi",
				{
					type: "tool.started",
					name: "exec",
					command: `curl -H "Authorization: Bearer ${secret}" https://example.test`,
				},
			],
		] as const) {
			const [step] = laneAgentSteps(executor, event);
			expect(step!.kind).toBe("command");
			expect(step!.text).not.toContain(secret);
		}
	});

	it("records Devin PreToolUse steps without file contents and projects tedi runtime events safely", () => {
		const dir = mkdtempSync(join(tmpdir(), "devin-step-log-"));
		try {
			const logPath = join(dir, "steps.jsonl");
			recordDevinLaneStep(
				JSON.stringify({
					tool_name: "write",
					tool_input: {
						file_path: "src/safe.ts",
						content: "PRIVATE FILE BODY",
					},
				}),
				undefined,
				logPath,
			);
			const saved = readFileSync(logPath, "utf8");
			expect(saved).not.toContain("PRIVATE FILE BODY");
			expect(laneAgentSteps("devin", JSON.parse(saved.trim()))).toEqual([
				{ kind: "file_change", text: "src/safe.ts" },
			]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
		expect(
			tediRuntimeEventToStepRecord({
				id: "e1",
				kind: "tool.started",
				name: "edit_file",
				path: "src/safe.ts",
				resultPreview: "PRIVATE OUTPUT",
			}),
		).toEqual({ type: "tool.started", name: "edit_file", path: "src/safe.ts" });
		expect(
			tediRuntimeEventToStepRecord({
				id: "e2",
				kind: "message.completed",
				role: "user",
				text: "ignored user prompt",
			}),
		).toBeNull();
	});
});

describe("run step log", () => {
	const message = (id: string, kind: RunMessage["kind"] = "follow_up") => ({
		id,
		kind,
		body: "Also cover pricing.",
		senderType: "user",
		senderId: "fictional-owner",
		createdAt: "2026-11-19T10:00:00.000Z",
	});

	it("keeps unsent steps after a failed send and delivers each message once", async () => {
		const calls: Array<{ seqs: number[]; applied: string[] }> = [];
		const replies: unknown[] = [
			new Error("Gateway unavailable"),
			{ accepted: 2, pending: [message("m1"), { id: 7 }, { kind: "other" }] },
			{ accepted: 1, pending: [message("m1")] },
		];
		const received: RunMessage[] = [];
		const logged: string[] = [];
		const log = createRunStepLog({
			send: async (steps, applied) => {
				calls.push({ seqs: steps.map((step) => step.seq), applied });
				const reply = replies.shift();
				if (reply instanceof Error) throw reply;
				return reply;
			},
			onMessage: (received_) => received.push(received_),
			log: (event) => logged.push(event),
		});
		log.add("started", "Started codex with model test-model");
		log.add("message", "Reading the guide.");
		log.add("message", "   ");
		await log.flush();
		await log.flush();
		log.applied(["m1"]);
		log.add("finished", "Agent run ended: succeeded");
		await log.flush();
		expect(calls).toEqual([
			{ seqs: [0, 1], applied: [] },
			{ seqs: [0, 1], applied: [] },
			{ seqs: [2], applied: ["m1"] },
		]);
		expect(received.map((row) => row.id)).toEqual(["m1"]);
		expect(logged).toEqual(["run-steps-failed"]);
	});

	it("reports a timed-out flush and waits for the in-flight send before reading again", async () => {
		let release!: (value: unknown) => void;
		let sends = 0;
		const received: RunMessage[] = [];
		const log = createRunStepLog({
			send: async () => {
				if (++sends === 1)
					return new Promise((done) => {
						release = done;
					});
				return { pending: [message("m2")] };
			},
			onMessage: (row) => received.push(row),
			log: () => {},
		});
		expect(await log.flush(true, 1)).toBe(false);
		const retry = log.endTurn();
		expect(sends).toBe(1);
		release({ pending: [message("m1")] });
		await retry;
		expect(received.map((row) => row.id)).toEqual(["m1", "m2"]);
	});

	it("drops the oldest steps past 500 and sends at most 50 at a time", async () => {
		const sizes: number[] = [];
		let first: number | undefined;
		const log = createRunStepLog({
			send: async (steps) => {
				first ??= steps[0]?.seq;
				sizes.push(steps.length);
				return { accepted: steps.length, pending: [] };
			},
			onMessage: () => {},
			log: () => {},
		});
		for (let n = 0; n < 520; n++) log.add("message", `Step ${n}`);
		await log.flush();
		expect(first).toBe(20);
		expect(sizes).toEqual(Array(10).fill(50));
	});

	it("sends new steps promptly and polls an idle run every 15 seconds", async () => {
		let at = 0;
		const sentAt: number[] = [];
		const log = createRunStepLog({
			send: async (steps) => {
				sentAt.push(at);
				return { accepted: steps.length, pending: [] };
			},
			onMessage: () => {},
			log: () => {},
			now: () => at,
		});
		log.add("started", "Started");
		for (; at <= 90_000; at += 5_000) {
			if (at === 20_000 || at === 25_000) log.add("message", "Working");
			await log.tick();
		}
		expect(sentAt).toEqual([
			0, 15_000, 20_000, 25_000, 40_000, 55_000, 70_000, 85_000,
		]);
	});

	it("spreads sends so several runs stay under the shared call budget", async () => {
		let at = 0;
		let sends = 0;
		const logs = Array.from({ length: 5 }, () =>
			createRunStepLog({
				send: async (steps) => {
					sends++;
					return { accepted: steps.length, pending: [] };
				},
				onMessage: () => {},
				log: () => {},
				runs: () => 5,
				now: () => at,
			}),
		);
		for (; at < 60_000; at += 5_000)
			for (const log of logs) {
				log.add("message", "Working");
				await log.tick();
			}
		expect(sends).toBe(20);
	});

	it("backs off when rate limited, logs once per wait and resets on success", async () => {
		let at = 0;
		let limited = true;
		const sentAt: number[] = [];
		const logged: Array<{ at: number; event: string }> = [];
		const log = createRunStepLog({
			send: async (steps) => {
				sentAt.push(at);
				if (limited)
					throw new Error(
						"MCP tool error: Tool rate limit exceeded for bounded_write",
					);
				return { accepted: steps.length, pending: [] };
			},
			onMessage: () => {},
			log: (event) => logged.push({ at, event }),
			now: () => at,
		});
		log.add("started", "Started");
		for (; at < 240_000; at += 5_000) {
			// A turn-end send inside a wait is tried but not logged again.
			if (at === 15_000) await log.flush(true);
			if (at === 230_000) limited = false;
			await log.tick();
		}
		expect(sentAt).toEqual([
			0, 10_000, 15_000, 55_000, 115_000, 175_000, 235_000,
		]);
		expect(logged).toEqual(
			[0, 10_000, 55_000, 115_000, 175_000].map((at) => ({
				at,
				event: "run-steps-failed",
			})),
		);
		// After the success the run is back to one send every 5 seconds.
		log.add("message", "Working");
		at = 240_000;
		await log.tick();
		expect(sentAt.at(-1)).toBe(240_000);
	});

	it("stops sending for the run once the server has no step tool", async () => {
		let calls = 0;
		const logged: string[] = [];
		const log = createRunStepLog({
			send: async () => {
				calls++;
				throw new RunStepsUnavailableError("absent or ambiguous");
			},
			onMessage: () => {},
			log: (event) => logged.push(event),
		});
		log.add("started", "Started");
		await log.flush();
		log.add("message", "More");
		await log.flush(true);
		expect(calls).toBe(1);
		expect(logged).toEqual(["run-steps-unavailable"]);
	});

	it("stops sending once the Attempt is stale", async () => {
		let calls = 0;
		const logged: string[] = [];
		const log = createRunStepLog({
			send: async () => {
				calls++;
				throw new Error("CONFLICT: STALE_ATTEMPT");
			},
			onMessage: () => {},
			log: (event) => logged.push(event),
		});
		log.add("started", "Started");
		await log.flush();
		log.add("message", "More");
		await log.flush(true);
		expect(calls).toBe(1);
		expect(logged).toEqual(["run-steps-stopped"]);
	});

	it("tells a missing step tool from a failure worth retrying", () => {
		for (const text of [
			"Unknown typed Work endpoint",
			"Native Work callable work.append_work_attempt_steps is absent or ambiguous",
			"Work native descriptor is denied, ineligible or has no current schema provenance",
			"Native Work endpoint mismatch",
		])
			expect(runStepToolMissing(text)).toBe(true);
		for (const text of [
			"Work native command deadline exceeded",
			"fetch failed",
			"CONFLICT: STALE_ATTEMPT",
		])
			expect(runStepToolMissing(text)).toBe(false);
	});
});
