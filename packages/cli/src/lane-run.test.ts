import { afterEach, describe, expect, it, spyOn } from "bun:test";
import {
	mkdirSync,
	mkdtempSync,
	writeFileSync,
	readFileSync,
	rmSync,
	existsSync,
	chmodSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { codeModeLiteral } from "@tedix/api-contract/utils/code-mode-literal";
import { prepareLaneAgent, type LaneAgentTurnResult } from "./lane-agent";
import { runLane } from "./lane";
import { runLaneProcess, LANE_HEARTBEAT_MS, toolUsageLabel } from "./lane-run";
import { codexTranscript } from "./lane-telemetry";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
});
/** A fictional ACP agent: it loads any session and answers each prompt with `updates`, then `result`. */
function acpCli(
	updates: unknown[],
	result: Record<string, unknown> = { stopReason: "end_turn" },
	loaded: Record<string, unknown> = {},
) {
	return `#!${process.execPath}
const send = value => process.stdout.write(JSON.stringify(value) + '\\n');
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
 const m = JSON.parse(line);
 if (m.method === 'initialize') { send({jsonrpc:'2.0',id:m.id,result:{agentCapabilities:{loadSession:true}}}); return; }
 if (m.method === 'session/load') { send({jsonrpc:'2.0',id:m.id,result:{sessionId:m.params.sessionId,...${codeModeLiteral(loaded)}}}); return; }
 if (m.method === 'session/prompt') {
  for (const update of ${codeModeLiteral(updates)}) send({jsonrpc:'2.0',method:'session/update',params:{sessionId:m.params.sessionId,update}});
  send({jsonrpc:'2.0',id:m.id,result:${codeModeLiteral(result)}}); return;
 }
 if (m.id !== undefined) send({jsonrpc:'2.0',id:m.id,result:{}});
});
`;
}
function fixture() {
	const dir = mkdtempSync(join(tmpdir(), "lane-wrapper-test-"));
	dirs.push(dir);
	const brief = join(dir, "brief.txt");
	writeFileSync(brief, "Fix a fictional widget");
	const out = join(dir, "child.json");
	const script = join(dir, "child.js");
	writeFileSync(
		script,
		`const fs=require('node:fs');let text='';process.stdin.on('data',c=>text+=c);process.stdin.on('end',()=>{fs.writeFileSync(${codeModeLiteral(out)},JSON.stringify({text,workspace:process.env.TEDIX_WORKSPACE,organization:process.env.TEDIX_ORGANIZATION,thread:process.env.CODEX_THREAD_ID,session:process.env.CODEX_SESSION_ID,parent:process.env.TEDIX_AGENT_SESSION,principal:process.env.TEDIX_EXTERNAL_AGENT,lane:process.env.TEDIX_LANE_ID,label:process.env.TEDIX_LANE_LABEL,receipt:process.env.TEDIX_LANE_TELEMETRY_PATH}));setTimeout(()=>process.exit(Number(process.argv[2]||0)),60);});`,
	);
	const args = [
		"run",
		"--executor",
		"skill",
		"--project",
		"00000000-0000-4000-8000-000000000001",
		"--brief",
		brief,
		"--",
		process.execPath,
		script,
	];
	return { args, out };
}
describe("lane launcher", () => {
	it.each([
		{ limits: { timeoutSec: 0.25 }, reason: "wall time", executor: "skill" },
		{ limits: { maxTurns: 1 }, reason: "turn", executor: "opencode" },
		{
			limits: { maxCostUsd: 0.001, usdPerMillionTokens: 10 },
			reason: "estimated cost",
			executor: "opencode",
		},
	])(
		"stops a live child at the $reason limit and retains the reason",
		async ({ limits, reason, executor }) => {
			const { args } = fixture();
			args[2] = executor;
			const script = args.at(-1)!;
			if (executor === "skill") {
				writeFileSync(
					script,
					"process.stdin.resume(); setInterval(() => {}, 1000);",
				);
			} else {
				writeFileSync(
					script,
					acpCli([], {
						stopReason: "end_turn",
						usage: { inputTokens: 100, outputTokens: 10 },
					}),
				);
				chmodSync(script, 0o700);
				args.splice(-2, 2, script);
				args.splice(args.indexOf("--"), 0, "--model", "fictional/model");
			}
			const reports: Record<string, unknown>[] = [];
			let spawned = false;
			const state = {
				startedAt: Date.now(),
				turns: 0,
				tokens: 0,
				reason: undefined as string | undefined,
			};
			expect(
				await runLaneProcess(args, {
					limits,
					limitState: state,
					onSpawn: () => {
						spawned = true;
					},
					sessionKey:
						executor === "opencode"
							? "ses_0123456789abABCDEFGHIJKLMN"
							: undefined,
					report: async (input) => {
						reports.push(input);
						return {};
					},
				}),
			).toBe(1);
			expect(spawned).toBe(true);
			expect(state.reason).toContain(`Attempt ${reason} limit reached`);
			expect(reports.at(-1)!.telemetry).toMatchObject({
				outcome: "failed",
				finalMessage: state.reason,
			});
			// The same Attempt must not gain a fresh allowance on a resumed launch.
			spawned = false;
			expect(
				await runLaneProcess(args, {
					limits,
					limitState: JSON.parse(JSON.stringify(state)),
					sessionKey:
						executor === "opencode"
							? "ses_0123456789abABCDEFGHIJKLMN"
							: undefined,
					onSpawn: () => {
						spawned = true;
					},
					report: async () => ({}),
				}),
			).toBe(1);
			expect(spawned).toBe(false);
		},
	);
	// Codex may announce a turn before or after it answers the start request.
	it.each(["reply", "notice"])(
		"steers the active Codex turn and keeps its server for the next turn (%s first)",
		async (first) => {
			const { args, out } = fixture();
			const codex = join(out, "..", "codex");
			const threadId = "00000000-0000-4000-8000-000000000002";
			writeFileSync(
				codex,
				`#!${process.execPath}
const send = (message) => console.log(JSON.stringify(message));
let turns = 0;
const reply = (id, result) => send({ id, result });
const finish = (threadId, turnId, text) => {
	const usage = { method: "thread/tokenUsage/updated", params: { threadId, turnId, tokenUsage: { total: { inputTokens: 100 * turns, outputTokens: 10 * turns, cachedInputTokens: 50 * turns, reasoningOutputTokens: 0 }, last: { inputTokens: 100, outputTokens: 10, cachedInputTokens: 50, reasoningOutputTokens: 0 } } } };
	send(usage); send(usage);
	send({ method: "item/completed", params: { threadId, turnId, item: { type: "agentMessage", id: "message-" + turnId, text } } });
	send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed" } } });
};
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
	const { id, method, params } = JSON.parse(line);
	if (method === "initialize") reply(id, {});
	if (method === "thread/start") {
		if (params.approvalPolicy !== "never" || params.sandbox !== "read-only" || params.config.model_reasoning_effort !== "high") process.exit(4);
		reply(id, {
		thread: { id: ${JSON.stringify(threadId)}, path: "unused.jsonl", cliVersion: "0.170.0" },
		model: "test-model",
		modelProvider: "test-provider",
	});
	}
	if (method === "turn/start") {
		const turnId = String(++turns);
		if (params.outputSchema.type !== "object" || params.effort !== "high" || params.approvalPolicy !== "never") process.exit(2);
		const started = () => send({ method: "turn/started", params: { threadId: params.threadId, turn: { id: turnId } } });
		if (process.env.FIRST === "notice") started();
		reply(id, { turn: { id: turnId } });
		if (process.env.FIRST !== "notice") started();
		if (turns === 2) finish(params.threadId, turnId, '{"text":"next turn"}');
	}
	if (method === "turn/steer") {
		if (params.expectedTurnId !== String(turns)) process.exit(3);
		reply(id, { turnId: params.expectedTurnId });
		finish(params.threadId, params.expectedTurnId, JSON.stringify({ text: params.input[0].text }));
	}
});
`,
				{ mode: 0o700 },
			);
			args[2] = "codex";
			args.splice(-2, 2);
			args.splice(3, 0, "--model", "test-model");
			const { agent } = await prepareLaneAgent(
				"codex",
				join(out, ".."),
				codex,
				undefined,
				undefined,
				{ FIRST: first },
				{
					effort: "high",
					permission: { sandbox: "read-only", approval: "never" },
				},
			);
			const steps: string[] = [];
			const pids: number[] = [];
			const outputSchema = {
				type: "object",
				properties: { text: { type: "string" } },
				required: ["text"],
				additionalProperties: false,
			};
			let delivery: Promise<boolean> | undefined;
			const reportedUsage: unknown[] = [];
			const reportedSamples: unknown[] = [];
			const terminals: LaneAgentTurnResult[] = [];
			const run = (
				outputPath: string,
				onTurnStarted: () => void,
				terminal?: LaneAgentTurnResult,
			) =>
				runLaneProcess(args, {
					sessionKey: threadId,
					admitted: true,
					report: async () => ({}),
					onTelemetry: (telemetry) => {
						reportedUsage.push(telemetry.usage);
						reportedSamples.push(telemetry.usageSamples);
					},
					onAgentStep: (step) => steps.push(step.text),
					onSpawn: (pid) => pids.push(pid),
					nativeAgent: {
						agent,
						outputPath,
						outputSchema,
						terminal,
						checkpoint() {},
						onTurnStarted,
						onTerminal: (result) => terminals.push(result),
					},
				});
			try {
				expect(
					await run(out, () => {
						delivery = agent.steer!("Use the updated brief", "test-steer");
					}),
				).toBe(0);
				expect(await delivery).toBe(true);
				expect(JSON.parse(readFileSync(out, "utf8"))).toEqual({
					text: "Use the updated brief",
				});
				expect(await run(`${out}.second`, () => {})).toBe(0);
				expect(reportedUsage).toEqual([
					{ input: 100, output: 10, cached: 50, reasoning: 0 },
					{ input: 200, output: 20, cached: 100, reasoning: 0 },
				]);
				expect(reportedSamples).toEqual([
					[
						{
							model: "test-model",
							input: 100,
							output: 10,
							cached: 50,
							reasoning: 0,
							cacheWrite: 0,
						},
					],
					undefined,
				]);
				expect(pids).toEqual([pids[0]!, pids[0]!]);
				expect(steps).toEqual([
					'{"text":"Use the updated brief"}',
					'{"text":"next turn"}',
				]);
				// A stored terminal result is replayed; no third turn is sent.
				const stored = terminals[1]!;
				expect(stored).toMatchObject({
					event: { turnId: "2", status: "completed" },
					message: '{"text":"next turn"}',
				});
				expect(await run(`${out}.replayed`, () => {}, stored)).toBe(0);
				expect(readFileSync(`${out}.replayed`, "utf8")).toBe(
					'{"text":"next turn"}',
				);
				expect(steps).toHaveLength(2);
				expect(terminals.slice(1)).toEqual([stored, stored]);
			} finally {
				await agent.close();
			}
		},
	);
	it("gives every launch into one Attempt's folder its own output files", async () => {
		const { args, out } = fixture();
		const output = join(out, "..", "attempt");
		mkdirSync(output);
		writeFileSync(
			args.at(-1)!,
			`console.log('out ' + process.argv[2]); console.error('err ' + process.argv[2]);`,
		);
		const turn = (name: string) =>
			runLaneProcess([...args, name], {
				detachedChild: true,
				detachedOutputDirectory: output,
				forwardSignals: false,
				admitted: true,
				report: async () => ({}),
			});
		const read = (file: string) => readFileSync(join(output, file), "utf8");
		// The first turn, then a follow-up turn of the same Attempt.
		expect(await turn("first")).toBe(0);
		expect(await turn("second")).toBe(0);
		expect(read("stdout-0.log")).toBe("out first\n");
		expect(read("stderr-0.log")).toBe("err first\n");
		expect(read("stdout-1.log")).toBe("out second\n");
		expect(read("stderr-1.log")).toBe("err second\n");
		// After a restart the folder may hold a file from a turn that broke off.
		writeFileSync(join(output, "stderr-6.log"), "left by an earlier runner");
		expect(await turn("resumed")).toBe(0);
		expect(read("stdout-7.log")).toBe("out resumed\n");
		expect(read("stderr-6.log")).toBe("left by an earlier runner");
		expect(read("stdout-0.log")).toBe("out first\n");
	});

	it("detached worker keeps writing after its runner parent is killed", async () => {
		const { args, out } = fixture();
		const progress = `${out}.progress`;
		writeFileSync(
			args.at(-1)!,
			`const fs=require('node:fs'); const path=require('node:path'); fs.writeFileSync(${codeModeLiteral(out)},JSON.stringify({pid:process.pid,dir:path.dirname(process.env.TEDIX_LANE_TELEMETRY_PATH)})); let n=0; process.stdin.resume(); setInterval(()=>{fs.writeSync(1,'x'.repeat(16384));fs.writeSync(2,'y'.repeat(16384));fs.writeFileSync(${codeModeLiteral(progress)},String(++n));},10);`,
		);
		const parent = spawn(
			process.execPath,
			[
				"-e",
				`import {runLaneProcess} from ${codeModeLiteral(join(import.meta.dir, "lane-run.ts"))}; await runLaneProcess(${codeModeLiteral(args)},{detachedChild:true,forwardSignals:false,report:async()=>({})});`,
			],
			{ stdio: "ignore" },
		);
		let pid: number | undefined;
		try {
			for (let n = 0; n < 200 && !existsSync(progress); n++)
				await Bun.sleep(10);
			expect(existsSync(progress)).toBe(true);
			const worker = JSON.parse(readFileSync(out, "utf8"));
			pid = worker.pid;
			dirs.push(worker.dir);
			const before = Number(readFileSync(progress, "utf8"));
			parent.kill("SIGKILL");
			for (
				let n = 0;
				n < 200 && Number(readFileSync(progress, "utf8")) < before + 64;
				n++
			)
				await Bun.sleep(10);
			expect(Number(readFileSync(progress, "utf8"))).toBeGreaterThanOrEqual(
				before + 64,
			);
			expect(() => process.kill(pid!, 0)).not.toThrow();
		} finally {
			parent.kill("SIGKILL");
			if (pid) process.kill(-pid, "SIGTERM");
		}
	});
	it.each([true, false])(
		"signal forwarding can yield to dispatcher drain: %s",
		async (forwardSignals) => {
			const { args, out } = fixture();
			const release = `${out}.release`;
			writeFileSync(
				args.at(-1)!,
				`const fs=require('node:fs'); process.stdin.resume(); fs.writeFileSync(${codeModeLiteral(out)},'{}'); setInterval(()=>{if(fs.existsSync(${codeModeLiteral(release)}))process.exit(0)},5);`,
			);
			const previous = new Set(process.listeners("SIGTERM"));
			let draining = false;
			const stop = () => {
				draining = true;
			};
			process.on("SIGTERM", stop);
			try {
				const run = runLaneProcess(args, {
					forwardSignals,
					report: async () => ({}),
				});
				for (let n = 0; n < 200 && !existsSync(out); n++)
					await new Promise((done) => setTimeout(done, 5));
				expect(existsSync(out)).toBe(true);
				for (const listener of process.listeners("SIGTERM"))
					if (!previous.has(listener)) listener.call(process, "SIGTERM");
				expect(draining).toBe(true);
				if (!forwardSignals) writeFileSync(release, "done");
				const result = await run;
				if (forwardSignals) expect(result).not.toBe(0);
				else expect(result).toBe(0);
			} finally {
				process.off("SIGTERM", stop);
			}
		},
	);

	it("keeps the Work title in every report and child hook despite wrapper preambles", async () => {
		const { args, out } = fixture();
		writeFileSync(
			args[args.indexOf("--brief") + 1]!,
			"Your exclusive source worktree is /fictional/repo.\n\n# Lane rules",
		);
		for (const label of ["Repair widget identity", undefined]) {
			const reports: Record<string, unknown>[] = [];
			const separator = args.indexOf("--");
			expect(
				await runLaneProcess(
					[
						...args.slice(0, separator),
						"--work-item",
						"00000000-0000-4000-8000-000000000002",
						...args.slice(separator),
					],
					{
						label,
						heartbeatMs: 10,
						report: async (input) => {
							reports.push(input);
							return {};
						},
					},
				),
			).toBe(0);
			expect(reports.length).toBeGreaterThan(2);
			expect(reports.every((report) => report.label === (label ?? ""))).toBe(
				true,
			);
			expect(JSON.parse(readFileSync(out, "utf8")).label).toBe(label ?? "");
		}
	});
	it("uses the first brief heading for a standalone lane", async () => {
		const { args, out } = fixture();
		writeFileSync(
			args[args.indexOf("--brief") + 1]!,
			"Read the guide first.\n# Repair widget identity\n\n## Tests",
		);
		await runLaneProcess(args, {
			report: async (input) => {
				expect(input.label).toBe("Repair widget identity");
				return {};
			},
		});
		expect(JSON.parse(readFileSync(out, "utf8")).label).toBe(
			"Repair widget identity",
		);
	});
	it("registers before launch, heartbeats, isolates identity and preserves a nonzero exit", async () => {
		const { args, out } = fixture();
		const reports: Record<string, unknown>[] = [];
		expect(
			await runLaneProcess([...args, "7"], {
				heartbeatMs: 10,
				report: async (input) => {
					reports.push(input);
					return {};
				},
			}),
		).toBe(7);
		const child = JSON.parse(readFileSync(out, "utf8"));
		expect(child.text).toBe("Fix a fictional widget");
		expect(child.lane).toBe(reports[0]!.sessionKey);
		expect(child.thread).toBeUndefined();
		expect(child.session).toBeUndefined();
		expect(child.parent).toBeUndefined();
		expect(reports.length).toBeGreaterThan(2);
		expect(reports[0]!.state).toBe("working");
		expect(reports.at(-1)!.state).toBe("error");
		expect((reports.at(-1)!.telemetry as { outcome: string }).outcome).toBe(
			"failed",
		);
		expect(existsSync(child.receipt)).toBe(false);
	});
	it("does not launch the child when registration fails", async () => {
		const { args, out } = fixture();
		await expect(
			runLaneProcess(args, {
				report: async () => {
					throw new Error("unavailable");
				},
			}),
		).rejects.toThrow("unavailable");
		expect(existsSync(out)).toBe(false);
	});
	it("launches an admitted child without activity reports and records its final observation", async () => {
		const { args, out } = fixture();
		const reports: Record<string, unknown>[] = [];
		expect(
			await runLaneProcess(args, {
				admitted: true,
				heartbeatMs: 10,
				report: async (input) => {
					reports.push(input);
					return {};
				},
			}),
		).toBe(0);
		expect(existsSync(out)).toBe(true);
		expect(reports.map((input) => input.state)).toEqual(["done"]);
	});
	it("retains a complete idempotent observation when settlement fails, then replays that same lane", async () => {
		const { args, out } = fixture();
		let calls = 0;
		expect(
			await runLaneProcess(args, {
				report: async () => {
					if (++calls > 1) throw new Error("unavailable");
					return {};
				},
			}),
		).toBe(1);
		const child = JSON.parse(readFileSync(out, "utf8"));
		const saved = JSON.parse(readFileSync(child.receipt, "utf8"));
		dirs.push(join(child.receipt, ".."));
		expect(saved.sessionKey).toBe(child.lane);
		expect(saved.telemetry.outcome).toBe("succeeded");
		let retry: Record<string, unknown> | undefined;
		expect(
			await runLaneProcess(["report", "--input-file", child.receipt], {
				report: async (input) => {
					retry = input;
					return {};
				},
			}),
		).toBe(0);
		expect(retry).toEqual(saved);
	});
	it("does not traverse for an untrusted native thread id", () => {
		expect(
			codexTranscript("../../other", { CODEX_HOME: "/not/read" }),
		).toBeUndefined();
	});
	it("finds no Codex transcript before Codex has saved any thread", () => {
		expect(
			codexTranscript("00000000-0000-4000-8000-000000000002", {
				CODEX_HOME: "/not/created",
			}),
		).toBeUndefined();
	});
});

it("routes global workspace options to a preview without making a live call", async () => {
	const dir = mkdtempSync(join(tmpdir(), "lane-preview-test-"));
	dirs.push(dir);
	const path = join(dir, "session.jsonl");
	writeFileSync(
		path,
		JSON.stringify({
			timestamp: "2026-10-17T10:00:00.000Z",
			type: "session_meta",
			payload: { id: "fictional-session", cwd: "/fictional/repo" },
		}),
	);
	expect(
		await runLane([
			"-w",
			"fictional",
			"import",
			"--executor",
			"codex",
			"--project",
			"00000000-0000-4000-8000-000000000001",
			"--transcript",
			path,
		]),
	).toBe(0);
});

it("stores outcome text before truncation while preserving structured telemetry", async () => {
	const { out } = fixture();
	const path = join(out, "..", "session.jsonl");
	const finalMessage = JSON.stringify({
		workItemId: "fictional-work",
		outcomeText: "The editor is ready. ".repeat(20),
		outcome: "completed",
	});
	writeFileSync(
		path,
		[
			{
				type: "session_meta",
				timestamp: "2026-11-22T10:00:00Z",
				payload: { id: "fictional-session" },
			},
			{
				type: "event_msg",
				timestamp: "2026-11-22T10:01:00Z",
				payload: { type: "agent_message", message: finalMessage },
			},
		]
			.map((row) => JSON.stringify(row))
			.join("\n"),
	);
	const reports: Record<string, unknown>[] = [];
	expect(
		await runLaneProcess(
			[
				"import",
				"--executor",
				"codex",
				"--project",
				"00000000-0000-4000-8000-000000000001",
				"--transcript",
				path,
				"--apply",
			],
			{
				report: async (input) => {
					reports.push(input);
					return {};
				},
			},
		),
	).toBe(0);
	expect(reports[0]?.summary).toBe(
		JSON.parse(finalMessage).outcomeText.slice(0, 200),
	);
	expect((reports[0]?.telemetry as { finalMessage: string }).finalMessage).toBe(
		finalMessage,
	);
});

it("reports owner Claude request tokens and preserves its explicit pricing scope", async () => {
	const dir = mkdtempSync(join(tmpdir(), "claude-owner-usage-"));
	dirs.push(dir);
	const path = join(dir, "owner.jsonl");
	writeFileSync(
		path,
		JSON.stringify({
			type: "assistant",
			sessionId: "owner-session",
			timestamp: "2026-11-25T10:00:00Z",
			message: {
				id: "response-one",
				model: "fictional-model",
				stop_reason: "end_turn",
				content: [],
				usage: {
					input_tokens: 5,
					cache_read_input_tokens: 10,
					cache_creation_input_tokens: 3,
					output_tokens: 2,
				},
			},
		}),
	);
	for (const explicitFlag of [true, false]) {
		const reports: Record<string, unknown>[] = [];
		await runLaneProcess(
			[
				"report",
				"--lane-transcript",
				path,
				"--input",
				JSON.stringify({
					harness: "claude-code",
					sessionKey: "owner-session",
					state: "working",
					summary: "Reading a widget",
					label: "Widget",
					...(!explicitFlag
						? { telemetry: { rateScope: "fictional-scope" } }
						: {}),
				}),
				...(explicitFlag ? ["--rate-scope", "fictional-scope"] : []),
			],
			{
				report: async (input) => {
					reports.push(input);
					return {};
				},
			},
		);
		expect(reports[0]?.telemetry).toMatchObject({
			source: "hook",
			provider: "anthropic",
			rateScope: "fictional-scope",
			finishedAt: null,
			usage: { input: 18, cached: 10, output: 2, reasoning: 0 },
			usageSamples: [
				{
					model: "fictional-model",
					input: 18,
					cached: 10,
					output: 2,
					reasoning: 0,
					cacheWrite: 3,
				},
			],
		});
	}
});

it.each([false, true])(
	"pins the child's workspace and organization and sets its identity only after admission (%s)",
	async (admitted) => {
		const { args, out } = fixture();
		const agentIdentity = { session: "codex:child", principal: "test-runner" };
		expect(
			await runLaneProcess(args, {
				childScope: { workspace: "acme", organization: "org_acme" },
				admitted,
				agentIdentity,
				report: async () => ({}),
			}),
		).toBe(0);
		const child = JSON.parse(readFileSync(out, "utf8"));
		expect(child.workspace).toBe("acme");
		expect(child.organization).toBe("org_acme");
		expect(child.parent).toBe(admitted ? agentIdentity.session : undefined);
		expect(child.principal).toBe(
			admitted ? agentIdentity.principal : undefined,
		);
	},
);

it("streams OpenCode steps with tool-call deduplication and reports Devin and tedi steps from TEDIX_LANE_STEP_LOG", async () => {
	// OpenCode: pending -> in progress -> completed for the same tool call emits once.
	{
		const dir = mkdtempSync(join(tmpdir(), "opencode-steps-test-"));
		dirs.push(dir);
		const brief = join(dir, "brief.txt");
		writeFileSync(brief, "Run tests");
		const executable = join(dir, "opencode");
		const sessionId = "ses_0123456789abABCDEFGHIJKLMN";
		const tool = {
			toolCallId: "c1",
			title: "bash",
			kind: "execute",
			rawInput: { command: "bun test" },
		};
		writeFileSync(
			executable,
			acpCli([
				{ sessionUpdate: "tool_call", ...tool, status: "pending" },
				{ sessionUpdate: "tool_call_update", ...tool, status: "in_progress" },
				{ sessionUpdate: "tool_call_update", ...tool, status: "completed" },
				{
					sessionUpdate: "agent_message_chunk",
					content: { type: "text", text: "All checks passed." },
				},
			]),
		);
		chmodSync(executable, 0o700);
		const steps: unknown[] = [];
		const events: number[] = [];
		const code = await runLaneProcess(
			[
				"run",
				"--executor",
				"opencode",
				"--model",
				"fictional/model",
				"--project",
				"00000000-0000-4000-8000-000000000001",
				"--brief",
				brief,
				"--",
				executable,
			],
			{
				cwd: dir,
				sessionKey: sessionId,
				onAgentEvent: (observedAt) => events.push(observedAt),
				onAgentStep: (step) => steps.push(step),
				report: async () => ({}),
			},
		);
		expect(code).toBe(0);
		expect(steps).toEqual([
			{ kind: "command", text: "bun test" },
			{ kind: "message", text: "All checks passed." },
		]);
		expect(events.length).toBeGreaterThanOrEqual(4);
	}

	// tedi: reads live steps from TEDIX_LANE_STEP_LOG and falls back to finalMessage when no message step arrived.
	{
		const dir = mkdtempSync(join(tmpdir(), "tedi-steps-test-"));
		dirs.push(dir);
		const brief = join(dir, "brief.txt");
		writeFileSync(brief, "Run tests");
		const executable = join(dir, "tedi-turn-fake");
		writeFileSync(
			executable,
			`#!${process.execPath}
const fs = require("node:fs");
if (process.env.TEDIX_LANE_STEP_LOG) {
  fs.appendFileSync(process.env.TEDIX_LANE_STEP_LOG, JSON.stringify({ type: "tool.started", name: "machine_exec", command: "git status" }) + "\\n");
}
process.stdout.write("Tedi turn complete.");`,
		);
		chmodSync(executable, 0o700);
		const steps: unknown[] = [];
		const code = await runLaneProcess(
			[
				"run",
				"--executor",
				"tedi",
				"--project",
				"00000000-0000-4000-8000-000000000001",
				"--brief",
				brief,
				"--",
				executable,
			],
			{
				cwd: dir,
				onAgentStep: (step) => steps.push(step),
				report: async () => ({}),
			},
		);
		expect(code).toBe(0);
		expect(steps).toEqual([
			{ kind: "command", text: "git status" },
			{ kind: "message", text: "Tedi turn complete." },
		]);
	}
});

it("accepts a single executable override after -- for native lanes", async () => {
	const dir = mkdtempSync(join(tmpdir(), "native-override-test-"));
	const brief = join(dir, "brief.txt");
	writeFileSync(brief, "Run tests");
	try {
		for (const executor of ["codex", "claude-code"]) {
			const run = (...command: string[]) =>
				runLaneProcess(
					[
						"run",
						"--executor",
						executor,
						"--project",
						"00000000-0000-4000-8000-000000000001",
						"--brief",
						brief,
						"--",
						...command,
					],
					{ cwd: dir, report: async () => ({}) },
				);
			await expect(run("/nonexistent/agent", "--extra")).rejects.toThrow(
				"takes only an executable after --",
			);
			// A valid override passes validation; any later failure is from the adapter.
			await run("/nonexistent/agent").then(
				() => undefined,
				(error: unknown) =>
					expect(String(error)).not.toContain("takes only an executable"),
			);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("uses a 120-second cadence and coalesces overlapping heartbeat ticks", async () => {
	const { args } = fixture();
	let tick!: () => void;
	let interval: number | undefined;
	const schedule = globalThis.setInterval;
	const timer = spyOn(globalThis, "setInterval").mockImplementation(((
		callback: () => void,
		ms: number,
	) => {
		if (interval !== undefined) return schedule(callback, ms);
		tick = callback;
		interval = ms;
		return setTimeout(() => {}, 1000);
	}) as typeof setInterval);
	let release!: () => void;
	const pending = new Promise<void>((resolve) => {
		release = resolve;
	});
	const reports: Record<string, unknown>[] = [];
	try {
		const running = runLaneProcess(args, {
			report: async (input) => {
				reports.push(input);
				if (reports.length === 2) await pending;
				return {};
			},
		});
		while (!tick) await new Promise((resolve) => setTimeout(resolve, 1));
		expect(interval).toBe(LANE_HEARTBEAT_MS);
		expect(60_000 / interval!).toBe(0.5);
		tick();
		tick();
		tick();
		expect(reports).toHaveLength(2);
		release();
		expect(await running).toBe(0);
		expect(reports.map((r) => r.state)).toEqual(["working", "working", "done"]);
	} finally {
		release?.();
		timer.mockRestore();
	}
});

it("streams Antigravity and Cursor steps with deduplication and enforces turn/cost limits", async () => {
	for (const executor of ["antigravity", "cursor"] as const) {
		const { args, out } = fixture();
		const executable = join(out, "..", `${executor}-child`);
		writeFileSync(
			executable,
			acpCli(
				[
					{
						sessionUpdate: "tool_call",
						toolCallId: "tool-1",
						kind: "execute",
						title: "run_command",
						rawInput: { command: "bun test" },
						status: "in_progress",
					},
					{
						sessionUpdate: "tool_call_update",
						toolCallId: "tool-1",
						status: "completed",
					},
					{
						sessionUpdate: "agent_message_chunk",
						content: { type: "text", text: "Checks pass." },
					},
				],
				{
					stopReason: "end_turn",
					usage: { inputTokens: 200, outputTokens: 40 },
				},
				{
					configOptions: [
						{
							id: "thought_level",
							category: "thought_level",
							currentValue: "medium",
						},
					],
				},
			),
		);
		chmodSync(executable, 0o700);
		args[2] = executor;
		args.splice(args.indexOf("--") + 1, 2, executable);
		const steps: unknown[] = [];
		const limitState = {
			startedAt: Date.now(),
			turns: 0,
			tokens: 0,
			reason: undefined as string | undefined,
		};
		const code = await runLaneProcess(args, {
			admitted: true,
			sessionKey: "test-session",
			limits: { maxCostUsd: 0.001, usdPerMillionTokens: 10 },
			limitState,
			onAgentStep: (step) => steps.push(step),
			report: async () => ({}),
		});
		expect(code).toBe(1);
		expect(limitState.reason).toContain("Attempt estimated cost limit reached");
		expect(steps).toEqual([
			{ kind: "command", text: "bun test" },
			{ kind: "message", text: "Checks pass." },
		]);
	}
});

it.each(["saved", "refused"] as const)(
	"prompts the fresh ACP session only when its dispatcher binding is %s",
	async (binding) => {
		const { args, out } = fixture();
		const executable = join(out, "..", "acp-child");
		args[2] = "antigravity";
		args.splice(args.indexOf("--") + 1, 2, executable);
		args.splice(args.indexOf("--"), 0, "--model", "fixture-model");
		writeFileSync(
			executable,
			`#!${process.execPath}
const fs = require('node:fs');
const path = ${codeModeLiteral(out)};
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
 const {id, method, params} = JSON.parse(line);
 let result;
 if (method === 'initialize') result = {agentCapabilities:{}};
 else if (method === 'session/new') result = {
  sessionId:'fresh-session',
  configOptions:[{id:'model',category:'model',currentValue:'fixture-model'},{id:'thought_level',category:'thought_level',currentValue:'medium'}],
 };
 else if (method === 'session/set_mode') result = {};
 else if (method === 'session/prompt') {
  const bound = fs.existsSync(path) ? fs.readFileSync(path, 'utf8') : null;
  fs.appendFileSync(path + '.prompt', JSON.stringify([bound, params.sessionId]) + '\\n');
  if (bound !== 'fresh-session' || params.sessionId !== bound) process.exit(42);
  result = {stopReason:'end_turn'};
 } else {
  console.error('Unexpected ACP method: ' + method);
  process.exit(43);
 }
 console.log(JSON.stringify({jsonrpc:'2.0', id, result}));
});`,
			{ mode: 0o700 },
		);
		const bindings: string[] = [];
		const status = await runLaneProcess(args, {
			admitted: true,
			sessionKey: "retained-session",
			bindAcpSession(id) {
				bindings.push(id);
				if (binding === "refused") throw new Error("Binding refused");
				writeFileSync(out, id);
			},
			report: async () => ({}),
		});
		expect(bindings).toEqual(["fresh-session"]);
		if (binding === "refused") {
			expect(status).toBe(1);
			expect(existsSync(out + ".prompt")).toBe(false);
		} else {
			expect(status).toBe(0);
			expect(readFileSync(out + ".prompt", "utf8")).toBe(
				JSON.stringify(["fresh-session", "fresh-session"]) + "\n",
			);
		}
	},
);

describe("toolUsageLabel", () => {
	it("reports shell commands as bash and caps long labels", () => {
		const command = `export TEDIX_AGENT_SESSION=opencode:ses_x ${"a ".repeat(300)}`;
		expect(toolUsageLabel(command, "execute")).toBe("bash");
		expect(toolUsageLabel(command).length).toBeLessThanOrEqual(100);
		expect(toolUsageLabel("read")).toBe("read");
	});
});
