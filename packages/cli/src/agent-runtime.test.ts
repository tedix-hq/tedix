import { expect, it } from "bun:test";
import type { AgentAdapter, AgentSession } from "./agent-adapter";
import { AgentEvents, AgentRuntime, agentActivity } from "./agent-runtime";
import { AgentUnavailable } from "./agent-unavailable";
import { agentFailure } from "./agent-failure";
import { agentProcess } from "./agent-process";

it("classifies typed failures ahead of misleading text and bounds redacted messages", () => {
	expect(
		agentFailure(
			Object.assign(new Error("quota timed out"), { status: 401 }),
			"turn",
		),
	).toMatchObject({ kind: "auth", retryable: false, phase: "turn" });
	expect(
		agentFailure(
			{
				status: 429,
				retryAt: 123,
				message:
					"Bearer private-value token=private-value https://user:password@example.invalid/?key=private-value",
			},
			"setup",
		),
	).toEqual({
		kind: "rate_limit",
		retryable: true,
		retryAt: 123,
		phase: "setup",
		message: "Bearer [redacted] token=[redacted] [redacted URL]",
	});
	expect(
		agentFailure(new AgentUnavailable("x".repeat(900)), "setup"),
	).toMatchObject({ kind: "unavailable", retryable: true });
	expect(
		agentFailure(new AgentUnavailable("x".repeat(900)), "setup").message.length,
	).toBe(500);
});

it("coalesces probes, expires them, and does not cache a failed read", async () => {
	let calls = 0;
	let now = 0;
	const adapter: AgentAdapter = {
		capabilities: () => ({
			resume: "none",
			interrupt: false,
			steering: false,
			longLivedProcess: false,
			pushesStatus: false,
			terminalStatusQuality: "weak",
			approvals: false,
		}),
		openSession: async () => {
			throw new Error("Not used by this check");
		},
		async probe() {
			calls++;
			if (calls === 1) throw new Error("invalid configuration");
			return { installed: true, signedIn: true, models: [], quota: null };
		},
	};
	const runtime = new AgentRuntime(adapter, { now: () => now, probeTtlMs: 10 });
	await expect(runtime.probe()).rejects.toThrow("invalid configuration");
	await Promise.all([runtime.probe(), runtime.probe()]);
	expect(calls).toBe(2);
	now = 11;
	await runtime.probe();
	expect(calls).toBe(3);
});

it("never replays an unconfirmed send, including another call before restart", async () => {
	let sends = 0;
	let checkpoints = 0;
	const session: AgentSession = {
		events: new AgentEvents(),
		startTurn: async () => {
			sends++;
			throw new AgentUnavailable("lost reply");
		},
		recover: async () => "unknown",
		snapshot: () => ({
			version: 1,
			sessionId: "test",
			cwd: "/test",
			settings: {},
		}),
		close: async () => {},
	};
	const runtime = new AgentRuntime({
		capabilities: () => ({
			resume: "native",
			interrupt: false,
			steering: false,
			longLivedProcess: true,
			pushesStatus: true,
			terminalStatusQuality: "strong",
			approvals: false,
		}),
		probe: async () => ({
			installed: true,
			signedIn: null,
			models: null,
			quota: null,
		}),
		openSession: async () => session,
	});
	const turn = { text: "brief", marker: "unique" };
	const checkpoint = async () => {
		checkpoints++;
	};
	await expect(runtime.startTurn(session, turn, checkpoint)).rejects.toThrow(
		"lost reply",
	);
	await expect(runtime.startTurn(session, turn, checkpoint)).rejects.toThrow(
		"not sent again",
	);
	expect(sends).toBe(1);
	expect(checkpoints).toBe(1);
});

it("times out silence during a turn while allowing repeated activity and idle sessions", async () => {
	const source = new AgentEvents();
	const iterator = agentActivity(source, 25)[Symbol.asyncIterator]();
	source.push({ type: "session_status", status: "ready" });
	await iterator.next();
	await Bun.sleep(35);
	source.push({ type: "turn_started", marker: "m", turnId: "t" });
	await iterator.next();
	for (let index = 0; index < 3; index++) {
		const next = iterator.next();
		await Bun.sleep(10);
		source.push({
			type: "usage",
			turnId: "t",
			inputTokens: index,
			outputTokens: index,
		});
		await next;
	}
	await expect(iterator.next()).rejects.toBeInstanceOf(AgentUnavailable);
	source.end();
});

it("terminates a process group, escalates past TERM and keeps output bounded", async () => {
	const timed = await agentProcess(
		process.execPath,
		[
			"-e",
			"const {spawn}=require('node:child_process'); spawn(process.execPath,['-e',\"process.on('SIGTERM',()=>{}); console.log('descendant ready'); setInterval(()=>{},1000)\"],{stdio:'inherit'}); process.on('SIGTERM',()=>{}); console.log('leader ready'); setInterval(()=>{},1000)",
		],
		{ timeoutMs: 200, graceMs: 30 },
	);
	expect(timed.error?.code).toBe("ETIMEDOUT");
	expect(timed.signal).toBe("SIGKILL");
	expect(timed.stdout).toContain("leader ready");
	expect(timed.stdout).toContain("descendant ready");
	const overflow = await agentProcess(
		process.execPath,
		["-e", "process.stdout.write('x'.repeat(10000)); setInterval(()=>{},1000)"],
		{ maxOutputBytes: 100, graceMs: 10 },
	);
	expect(overflow.error?.code).toBe("ERR_CHILD_PROCESS_STDIO_MAXBUFFER");
	expect(
		Buffer.byteLength(overflow.stdout) + Buffer.byteLength(overflow.stderr),
	).toBeLessThanOrEqual(100);
	expect((await agentProcess("/missing/agent-command", [])).error?.code).toBe(
		"ENOENT",
	);
});
