import { expect, it } from "bun:test";
import type { AgentAdapter, AgentSession } from "./agent-adapter";
import { AgentEvents, AgentRuntime, AgentStallMonitor } from "./agent-runtime";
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

it("reports and then stops only after two quiet windows with no open work", async () => {
	let now = 0;
	let childRunning = true;
	const stages: string[] = [];
	const stall = new AgentStallMonitor({
		warnAfterMs: 100,
		stopAfterWarningMs: 200,
		now: () => now,
		busy: () => childRunning,
		confirm: async () => {
			stages.push("confirm");
			return true;
		},
		onWarning: () => stages.push("warning"),
		onStall: () => stages.push("stop"),
	});
	const advance = (ms: number) => {
		now += ms;
		return stall.check();
	};
	try {
		stall.event({ type: "turn_started", marker: "m", turnId: "t" });
		await advance(300);
		childRunning = false;
		for (const event of [
			{ type: "tool", turnId: "t", id: "x", name: "tool", status: "open" },
			{ type: "request", turnId: "t", id: "x", status: "pending" },
			{ type: "subagent", turnId: "t", id: "x", status: "open" },
		] as const) {
			stall.event(event);
			await advance(300);
			if (event.type === "request")
				stall.event({ ...event, status: "resolved" });
			else stall.event({ ...event, status: "closed" });
		}
		await advance(60_000);
		expect(stages).toEqual([]);
		await advance(100);
		expect(stages).toEqual(["warning"]);
		stall.progress();
		await advance(100);
		await advance(199);
		expect(stages).toEqual(["warning", "warning"]);
		await advance(1);
		expect(stages).toEqual(["warning", "warning", "confirm", "stop"]);
	} finally {
		stall.close();
	}
});

it("keeps a single warning while confirmation is negative or unavailable", async () => {
	let now = 0;
	let reads = 0;
	const stages: string[] = [];
	const stall = new AgentStallMonitor({
		warnAfterMs: 100,
		stopAfterWarningMs: 200,
		now: () => now,
		busy: () => false,
		confirm: async () => {
			reads++;
			if (reads === 2) throw new Error("provider unavailable");
			return reads === 3;
		},
		onWarning: () => stages.push("warning"),
		onProgress: () => stages.push("progress"),
		onStall: () => stages.push("stop"),
	});
	for (now of [100, 300, 499, 500, 699]) await stall.check();
	expect(reads).toBe(2);
	expect(stages).toEqual(["warning"]);
	now = 700;
	await stall.check();
	expect(stages).toEqual(["warning", "stop"]);
});

it("recognizes closed work and unchanged provider snapshots in the active runtime turn", async () => {
	const events = new AgentEvents();
	const stages: string[] = [];
	const stopped = Promise.withResolvers<void>();
	const runtime = new AgentRuntime({
		capabilities: () => ({
			resume: "native",
			interrupt: true,
			steering: false,
			longLivedProcess: true,
			pushesStatus: false,
			reportsTurnLiveness: true,
			terminalStatusQuality: "strong",
			approvals: true,
		}),
		probe: async () => ({
			installed: true,
			signedIn: null,
			models: null,
			quota: null,
		}),
		openSession: async () => ({
			events,
			startTurn: async () => {},
			interrupt: async () => {
				stages.push("interrupted");
				stopped.resolve();
			},
			recover: async () => "delivered",
			snapshot: () => ({
				version: 1,
				sessionId: "test",
				cwd: "/test",
				settings: {},
			}),
			close: async () => events.end(),
		}),
	});
	const session = await runtime.openSession({ cwd: "/test", settings: {} });
	runtime.watchSession(session, {
		warnAfterMs: 20,
		onWarning: () => stages.push("warning"),
	});
	const iterator = session.events[Symbol.asyncIterator]();
	const consume = async (event: Parameters<AgentEvents["push"]>[0]) => {
		events.push(event);
		await iterator.next();
	};
	const status = {
		type: "turn_snapshot",
		turnId: "two",
		liveness: { progress: "unchanged", busy: false },
		telemetry: { usage: null, tools: {}, turns: 0 },
	} as const;
	try {
		await consume({ type: "turn_started", turnId: "one", marker: "m" });
		await consume({
			type: "turn_terminal",
			turnId: "one",
			status: "completed",
		});
		await consume({ type: "turn_started", turnId: "two", marker: "n" });
		await consume(status);
		await consume({
			type: "subagent",
			turnId: "two",
			id: "child",
			status: "open",
		});
		await consume({
			type: "subagent",
			turnId: "one",
			id: "child",
			status: "closed",
		});
		await Bun.sleep(85);
		expect(stages).toEqual([]);
		await consume({
			type: "subagent",
			turnId: "two",
			id: "child",
			status: "closed",
		});
		const timeout = setTimeout(
			() => stopped.reject(new Error("runtime did not interrupt")),
			1000,
		);
		try {
			for (let i = 0; i < 10; i++) {
				await consume(status);
				await Bun.sleep(9);
			}
			await stopped.promise;
		} finally {
			clearTimeout(timeout);
		}
		expect(stages).toEqual(["warning", "interrupted"]);
	} finally {
		await session.close();
		await iterator.return?.();
	}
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
