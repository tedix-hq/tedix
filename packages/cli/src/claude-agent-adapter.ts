import { heavyCommand } from "./utility-clamp";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
	closeSync,
	mkdirSync,
	openSync,
	readFileSync,
	readSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type {
	AgentAdapter,
	AgentSession,
	AgentSessionSnapshot,
} from "./agent-adapter";
import { agentFailure } from "./agent-failure";
import { agentProcess } from "./agent-process";
import { AgentEvents } from "./agent-runtime";
import { AgentUnavailable } from "./agent-unavailable";
import { createClaudeLaneThread } from "./claude-lane-thread";
import { readClaudeStreamLine } from "./claude-stream";
import { claudeConfigDirectory, claudeTranscript } from "./claude-transcript";
import { claudeExitFailure, readClaudeExit } from "./claude-turn-exit";
import { UUID } from "./hooks/hook-identifiers";
import { laneChildEnv } from "./lane-child-env";
import {
	agentExecutionSettings,
	executionFlags,
} from "./lane-execution-settings";

export interface ClaudeAdapterOptions {
	executable?: string;
	env?: NodeJS.ProcessEnv;
	onPrepared?: (
		metadata: Awaited<ReturnType<typeof createClaudeLaneThread>>,
	) => void;
	turnEnv?: () => NodeJS.ProcessEnv | undefined;
	turnDirectory?: () => string | undefined;
	onStderr?: (chunk: Buffer) => void;
	onSpawn?: (pid: number) => void;
	onLine?: (line: string) => void;
	/** Where each turn's output is spooled, so a restarted runner can reattach. */
	stateDirectory?: string;
	/** Setup checks and turn confirmation wait this long before reporting unavailable. */
	requestTimeoutMs?: number;
	pollMs?: number;
}

function alive(pid: number) {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/**
 * Claude Code runs one `claude -p` process per turn against a native session.
 * A long-lived stream process is not used: it cannot be reattached after a
 * runner restart. The turn's stdout goes to a file, so the process outlives
 * the runner and any later session can read how the turn ended.
 */
export function claudeAdapter(
	options: ClaudeAdapterOptions = {},
): AgentAdapter {
	const executable = options.executable ?? "claude";
	const env = { ...process.env, ...options.env };
	const requestTimeoutMs = options.requestTimeoutMs ?? 60_000;
	const stateDirectory =
		options.stateDirectory ??
		join(
			env.TEDIX_CONFIG_DIR || join(homedir(), ".tedix"),
			"agent-turns",
			"claude-code",
		);
	const version = async () => {
		const result = await agentProcess(executable, ["--version"], {
			env,
			timeoutMs: requestTimeoutMs,
		});
		if (result.error) throw result.error;
		return result.status === 0;
	};
	return {
		capabilities: () => ({
			resume: "native",
			interrupt: true,
			steering: false,
			longLivedProcess: false,
			pushesStatus: true,
			terminalStatusQuality: "strong",
			approvals: false,
		}),
		async probe() {
			let installed: boolean;
			try {
				installed = await version();
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT")
					return {
						installed: false,
						signedIn: null,
						models: null,
						quota: null,
					};
				throw error;
			}
			const auth = await agentProcess(executable, ["auth", "status"], {
				env,
				timeoutMs: requestTimeoutMs,
			});
			let signedIn: boolean | null = null;
			try {
				const status = JSON.parse(auth.stdout);
				if (typeof status.loggedIn === "boolean") signedIn = status.loggedIn;
			} catch {}
			return { installed, signedIn, models: null, quota: null };
		},
		async openSession(open) {
			// The session ID is chosen here, so repeating setup with one setupId repeats nothing.
			const prepared =
				options.onPrepared &&
				(await createClaudeLaneThread(
					open.cwd,
					executable,
					env,
					requestTimeoutMs,
					open.model,
					open.resume?.sessionId,
					agentExecutionSettings(open.settings),
				));
			if (prepared) options.onPrepared?.(prepared);
			const sessionId =
				prepared?.thread.id ??
				open.resume?.sessionId ??
				open.setupId ??
				randomUUID();
			if (!UUID.test(sessionId))
				throw new Error("Claude sessions need a UUID session ID");
			if (!prepared && !(await version()))
				throw new Error("Claude Code did not report its version");
			return claudeSession(sessionId, open, {
				executable,
				env,
				requestTimeoutMs,
				directory: join(stateDirectory, sessionId),
				pollMs: options.pollMs ?? 250,
				options,
			});
		},
	};
}

function claudeSession(
	sessionId: string,
	open: Parameters<AgentAdapter["openSession"]>[0],
	context: {
		executable: string;
		env: NodeJS.ProcessEnv;
		requestTimeoutMs: number;
		directory: string;
		pollMs: number;
		options: ClaudeAdapterOptions;
	},
): AgentSession {
	const snapshot: AgentSessionSnapshot = {
		version: 1,
		sessionId,
		cwd: open.cwd,
		model: open.model,
		settings: open.settings,
		...(open.resume?.pending && { pending: { ...open.resume.pending } }),
	};
	const events = new AgentEvents();
	const turnDirectory = () =>
		context.options.turnDirectory?.() ?? context.directory;
	const turnFile = (marker: string) =>
		join(
			turnDirectory(),
			createHash("sha256").update(marker).digest("hex").slice(0, 32),
		);
	let active:
		| {
				turnId: string;
				pid: number;
				output: string;
				offset: number;
				stderr: string;
				stderrOffset: number;
				exitFile: string;
				/** Started by an earlier observer: this one cannot see how it exited. */
				recovered: boolean;
				buffer: string;
				initialized: boolean;
				interrupted: boolean;
				timer: ReturnType<typeof setInterval>;
		  }
		| undefined;
	let closed = false;
	// A finished turn is reported once; recovering it again only confirms delivery.
	const finished = new Set<string>();

	const end = (
		turn: NonNullable<typeof active>,
		terminal: Parameters<AgentEvents["push"]>[0],
	) => {
		clearInterval(turn.timer);
		finished.add(turn.turnId);
		if (active === turn) active = undefined;
		events.push(terminal);
		events.push({
			type: "session_status",
			status: closed ? "closed" : "ready",
		});
	};
	const line = (turn: NonNullable<typeof active>, text: string) => {
		context.options.onLine?.(text);
		const result = readClaudeStreamLine(text, turn, (event) =>
			events.push(event),
		);
		if (result?.type === "init") {
			if (result.sessionId !== sessionId) {
				signal(turn, "SIGTERM");
				end(turn, {
					type: "turn_terminal",
					turnId: turn.turnId,
					status: "failed",
					failure: agentFailure(
						new Error("Claude started a different native session"),
						"turn",
					),
				});
				return;
			}
			turn.initialized = true;
			events.push({ type: "session_status", status: "running" });
		} else if (result) {
			end(turn, result);
		}
	};
	const read = (turn: NonNullable<typeof active>) => {
		const fd = openSync(turn.output, "r");
		try {
			const chunk = Buffer.alloc(64 * 1024);
			for (;;) {
				const size = readSync(fd, chunk, 0, chunk.length, turn.offset);
				if (!size) break;
				turn.offset += size;
				turn.buffer += chunk.subarray(0, size).toString("utf8");
			}
		} finally {
			closeSync(fd);
		}
		const lines = turn.buffer.split("\n");
		turn.buffer = lines.pop()!;
		for (const text of lines) if (active === turn) line(turn, text);
		forwardStderr(turn);
	};
	const forwardStderr = (turn: NonNullable<typeof active>) => {
		const receive = context.options.onStderr;
		if (!receive) return;
		let fd: number;
		try {
			fd = openSync(turn.stderr, "r");
		} catch {
			return;
		}
		try {
			const chunk = Buffer.alloc(64 * 1024);
			for (;;) {
				const size = readSync(fd, chunk, 0, chunk.length, turn.stderrOffset);
				if (!size) break;
				turn.stderrOffset += size;
				receive(Buffer.from(chunk.subarray(0, size)));
			}
		} finally {
			closeSync(fd);
		}
	};
	const signal = (turn: NonNullable<typeof active>, value: NodeJS.Signals) => {
		try {
			process.kill(process.platform === "win32" ? turn.pid : -turn.pid, value);
		} catch {}
	};
	const watch = (marker: string, pid: number, recovered = false) => {
		const base = turnFile(marker);
		const turnId = `${sessionId}:${base.slice(-32)}`;
		if (active?.turnId === turnId) return active;
		const turn: NonNullable<typeof active> = {
			turnId,
			pid,
			output: `${base}.jsonl`,
			offset: 0,
			stderr: `${base}.stderr`,
			stderrOffset: 0,
			exitFile: `${base}.exit`,
			recovered,
			buffer: "",
			initialized: false,
			interrupted: false,
			timer: setInterval(() => {
				if (active !== turn) return;
				const running = alive(pid);
				read(turn);
				if (active !== turn || running) return;
				const exit = readClaudeExit(turn.exitFile);
				end(
					turn,
					turn.interrupted
						? { type: "turn_terminal", turnId, status: "interrupted" }
						: turn.recovered && !exit
							? // A runner restart stops or loses the process; its session
								// history survives, so the caller can continue it.
								{
									type: "turn_terminal",
									turnId,
									status: "interrupted",
									recovered: true,
								}
							: {
									type: "turn_terminal",
									turnId,
									status: "failed",
									failure: claudeExitFailure(exit, turn.stderr),
								},
				);
			}, context.pollMs),
		};
		active = turn;
		context.options.onSpawn?.(pid);
		snapshot.pending = { marker, turnId };
		events.push({ type: "turn_started", marker, turnId });
		return turn;
	};

	events.push({ type: "session_status", status: "ready" });
	return {
		events,
		async startTurn({ text, marker }) {
			if (closed) throw new Error("Agent session is closed");
			if (active)
				throw new Error("Agent does not support steering an active turn");
			mkdirSync(turnDirectory(), { recursive: true, mode: 0o700 });
			const base = turnFile(marker);
			// Exclusive create: the file exists only if this marker was handed to a process.
			const output = openSync(`${base}.jsonl`, "wx", 0o600);
			// A file, not a pipe: the process outlives the runner, and its last
			// stderr line names the cause when it ends without a result.
			let stderr: number;
			try {
				stderr = openSync(`${base}.stderr`, "w", 0o600);
			} catch (error) {
				closeSync(output);
				throw error;
			}
			const started = !!claudeTranscript(
				sessionId,
				claudeConfigDirectory(context.env, open.cwd),
			);
			let pid: number | undefined;
			try {
				const child = spawn(
					...heavyCommand(
						context.executable,
						[
							...executionFlags(
								"claude-code",
								agentExecutionSettings(open.settings),
							),
							"-p",
							started ? "--resume" : "--session-id",
							sessionId,
							"--output-format",
							"stream-json",
							"--verbose",
							...(open.model ? ["--model", open.model] : []),
						],
						{ cwd: open.cwd, env: context.env },
					),
					{
						cwd: open.cwd,
						env: {
							...laneChildEnv(context.env),
							...context.options.turnEnv?.(),
						},
						detached: process.platform !== "win32",
						stdio: ["pipe", output, stderr],
					},
				);
				child.on("error", () => {});
				// Node reaps the child in the same callback, so the exit record is
				// written before the poller can see the process gone.
				child.on("exit", (code, signal) => {
					try {
						writeFileSync(`${base}.exit`, JSON.stringify({ code, signal }), {
							mode: 0o600,
						});
					} catch {}
				});
				child.stdin!.on("error", () => {});
				child.stdin!.end(text);
				child.unref();
				pid = child.pid;
			} finally {
				closeSync(output);
				closeSync(stderr);
			}
			if (!pid) throw new Error("Claude Code did not start");
			writeFileSync(`${base}.pid`, String(pid), { mode: 0o600 });
			const turn = watch(marker, pid);
			const deadline = Date.now() + context.requestTimeoutMs;
			// The poller may end the turn while this waits.
			const current = () => active;
			while (current() === turn && !turn.initialized) {
				if (Date.now() >= deadline) {
					const error = new AgentUnavailable(
						"Claude Code did not confirm the turn",
					);
					signal(turn, "SIGTERM");
					end(turn, {
						type: "turn_terminal",
						turnId: turn.turnId,
						status: "failed",
						failure: agentFailure(error, "turn"),
					});
					throw error;
				}
				await new Promise((done) => setTimeout(done, context.pollMs));
			}
		},
		turnProcessId: () => active?.pid,
		async interrupt() {
			const turn = active;
			if (!turn) return;
			turn.interrupted = true;
			signal(turn, "SIGTERM");
			setTimeout(() => {
				if (active === turn && alive(turn.pid)) signal(turn, "SIGKILL");
			}, 2000).unref();
		},
		async recover(marker) {
			if (closed) throw new Error("Agent session is closed");
			const base = turnFile(marker);
			// A terminal is already queued even if Claude exited without output.
			if (finished.has(`${sessionId}:${base.slice(-32)}`)) return "delivered";
			let output: string;
			let pid: number;
			try {
				output = readFileSync(`${base}.jsonl`, "utf8");
			} catch {
				return "absent";
			}
			try {
				pid = Number(readFileSync(`${base}.pid`, "utf8"));
			} catch {
				return "unknown";
			}
			if (!Number.isSafeInteger(pid) || pid <= 1 || (!output && !alive(pid)))
				return "unknown";
			watch(marker, pid, true);
			return "delivered";
		},
		snapshot: () => structuredClone(snapshot),
		async close() {
			if (closed) return;
			closed = true;
			// The turn's process keeps running; only this observer stops.
			if (active) clearInterval(active.timer);
			active = undefined;
			events.end();
		},
	};
}
