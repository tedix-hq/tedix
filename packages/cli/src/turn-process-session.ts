import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
	closeSync,
	mkdirSync,
	openSync,
	readFileSync,
	readSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type {
	AgentEvent,
	AgentOpenSession,
	AgentSession,
	AgentSessionSnapshot,
} from "./agent-adapter";
import { agentFailure } from "./agent-failure";
import { AgentEvents } from "./agent-runtime";
import { AgentUnavailable } from "./agent-unavailable";
import { laneTurnOutputPaths } from "./lane-output";

export type TurnDecision =
	| { status: "completed" }
	| { status: "failed"; message: string };

/** How one CLI's per-turn JSON-lines process maps onto adapter events. */
export interface TurnProtocol<State> {
	label: string;
	command(text: string): { args: string[]; stdin?: string };
	env(): NodeJS.ProcessEnv;
	start(): State;
	/** Reads one JSON event; a decision ends the turn now, "stop" ends its process. */
	event(
		state: State,
		event: Record<string, unknown>,
		turnId: string,
		push: (event: AgentEvent) => void,
	): TurnDecision | "stop" | undefined;
	/** The turn's process ended. A null status was not observed (a runner restart). */
	exit(state: State, status: number | null): TurnDecision;
	/** False once the provider finished its work, so child processes are not activity. */
	working?(state: State): boolean;
	/** True when the process only lingers after a finished turn and should be stopped. */
	lingering?(state: State, now: number): boolean;
	confirmStallSafe?(state: State): Promise<boolean>;
}

export interface TurnProcessContext {
	executable: string;
	directory: () => string;
	pollMs?: number;
	onSpawn?: (pid: number) => void;
	onLine?: (line: string) => void;
	onStderr?: (chunk: Buffer) => void;
}

function alive(pid: number) {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

function signalGroup(pid: number, value: NodeJS.Signals) {
	try {
		process.kill(process.platform === "win32" ? pid : -pid, value);
	} catch {}
}

/**
 * One detached process per turn against a native session. Output goes to the
 * turn's log files, so the process outlives the runner and a later session
 * can reattach by marker and read how the turn ended.
 */
export function turnProcessSession<State>(
	sessionId: string,
	open: AgentOpenSession,
	protocol: TurnProtocol<State>,
	context: TurnProcessContext,
	identity?: AgentSession["identity"],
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
	const pollMs = context.pollMs ?? 250;
	const turnFile = (marker: string) =>
		join(
			context.directory(),
			createHash("sha256").update(marker).digest("hex").slice(0, 32),
		);
	type Turn = {
		turnId: string;
		pid: number;
		files: { stdout: string; stderr: string };
		offsets: { stdout: number; stderr: number };
		buffer: string;
		/** Undefined while running or when this runner did not start the process. */
		status?: number;
		spawned: boolean;
		interrupted: boolean;
		lingered: boolean;
		state: State;
		timer: ReturnType<typeof setInterval>;
	};
	let active: Turn | undefined;
	let closed = false;
	const finished = new Set<string>();

	const end = (turn: Turn, decision: TurnDecision | "interrupted") => {
		clearInterval(turn.timer);
		finished.add(turn.turnId);
		if (active === turn) active = undefined;
		events.push(
			decision === "interrupted"
				? { type: "turn_terminal", turnId: turn.turnId, status: "interrupted" }
				: decision.status === "completed"
					? { type: "turn_terminal", turnId: turn.turnId, status: "completed" }
					: {
							type: "turn_terminal",
							turnId: turn.turnId,
							status: "failed",
							failure: agentFailure(new Error(decision.message), "turn"),
						},
		);
		events.push({
			type: "session_status",
			status: closed ? "closed" : "ready",
		});
	};
	const readFrom = (turn: Turn, stream: "stdout" | "stderr") => {
		let fd: number;
		try {
			fd = openSync(turn.files[stream], "r");
		} catch {
			return;
		}
		try {
			const chunk = Buffer.alloc(64 * 1024);
			for (;;) {
				const size = readSync(fd, chunk, 0, chunk.length, turn.offsets[stream]);
				if (!size) break;
				turn.offsets[stream] += size;
				const data = Buffer.from(chunk.subarray(0, size));
				if (stream === "stderr") context.onStderr?.(data);
				else turn.buffer += data.toString("utf8");
			}
		} finally {
			closeSync(fd);
		}
	};
	const read = (turn: Turn) => {
		readFrom(turn, "stderr");
		readFrom(turn, "stdout");
		const lines = turn.buffer.split("\n");
		turn.buffer = lines.pop()!;
		for (const text of lines) {
			if (active !== turn) return;
			context.onLine?.(text);
			let parsed: unknown;
			try {
				parsed = JSON.parse(text);
			} catch {
				continue;
			}
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
				continue;
			events.push({ type: "activity", turnId: turn.turnId });
			const decision = protocol.event(
				turn.state,
				parsed as Record<string, unknown>,
				turn.turnId,
				(event) => events.push(event),
			);
			if (decision === "stop") signalGroup(turn.pid, "SIGTERM");
			else if (decision) end(turn, decision);
		}
	};
	const poll = (turn: Turn) => {
		if (active !== turn) return;
		const running = turn.spawned ? turn.status === undefined : alive(turn.pid);
		read(turn);
		if (active !== turn) return;
		if (!running) {
			if (turn.buffer.trim()) {
				turn.buffer += "\n";
				read(turn);
				if (active !== turn) return;
			}
			end(
				turn,
				turn.interrupted
					? "interrupted"
					: protocol.exit(
							turn.state,
							turn.lingered ? 0 : turn.spawned ? turn.status! : null,
						),
			);
			return;
		}
		if (!turn.lingered && protocol.lingering?.(turn.state, Date.now())) {
			// The provider finished; only background work keeps the process alive.
			turn.lingered = true;
			context.onStderr?.(
				Buffer.from(
					`${protocol.label} finished its turn and only waits on background tasks; ending the run.\n`,
				),
			);
			signalGroup(turn.pid, "SIGTERM");
			setTimeout(() => {
				if (active === turn) signalGroup(turn.pid, "SIGKILL");
			}, 5000).unref();
		}
	};
	const watch = (
		marker: string,
		pid: number,
		files: Turn["files"],
		spawned: boolean,
	) => {
		const turnId = `${sessionId}:${turnFile(marker).slice(-32)}`;
		if (active?.turnId === turnId) return active;
		const turn: Turn = {
			turnId,
			pid,
			files,
			offsets: { stdout: 0, stderr: 0 },
			buffer: "",
			spawned,
			interrupted: false,
			lingered: false,
			state: protocol.start(),
			timer: setInterval(() => poll(turn), pollMs),
		};
		active = turn;
		context.onSpawn?.(pid);
		snapshot.pending = { marker, turnId };
		events.push({ type: "turn_started", marker, turnId });
		events.push({ type: "session_status", status: "running" });
		return turn;
	};

	events.push({ type: "session_status", status: "ready" });
	return {
		events,
		identity,
		async startTurn({ text, marker }) {
			if (closed) throw new Error("Agent session is closed");
			if (active)
				throw new Error("Agent does not support steering an active turn");
			const directory = context.directory();
			mkdirSync(directory, { recursive: true, mode: 0o700 });
			const base = turnFile(marker);
			const files = laneTurnOutputPaths(directory);
			// Exclusive create: the record exists only if this marker was handed to a process.
			writeFileSync(
				`${base}.turn`,
				JSON.stringify({ stdout: files.stdout, stderr: files.stderr }),
				{ flag: "wx", mode: 0o600 },
			);
			const stdout = openSync(files.stdout, "wx", 0o600);
			let stderr: number | undefined;
			const command = protocol.command(text);
			let pid: number | undefined;
			const status: { value?: number } = {};
			try {
				stderr = openSync(files.stderr, "wx", 0o600);
				const child = spawn(context.executable, command.args, {
					cwd: open.cwd,
					env: protocol.env(),
					detached: process.platform !== "win32",
					stdio: [
						command.stdin === undefined ? "ignore" : "pipe",
						stdout,
						stderr,
					],
				});
				child.on("error", () => {});
				child.on("exit", (code) => {
					status.value = code ?? 1;
					const turn = active;
					if (turn && turn.pid === child.pid && turn.spawned) {
						turn.status = status.value;
						poll(turn);
					}
				});
				if (command.stdin !== undefined) {
					child.stdin!.on("error", () => {});
					child.stdin!.end(command.stdin);
				}
				child.unref();
				pid = child.pid;
			} finally {
				closeSync(stdout);
				if (stderr !== undefined) closeSync(stderr);
			}
			if (!pid) throw new Error(`${protocol.label} did not start`);
			writeFileSync(`${base}.pid`, String(pid), { mode: 0o600 });
			const turn = watch(marker, pid, files, true);
			if (status.value !== undefined) {
				turn.status = status.value;
				poll(turn);
			}
		},
		turnProcessId: () =>
			active && (protocol.working?.(active.state) ?? true)
				? active.pid
				: undefined,
		...(protocol.confirmStallSafe && {
			confirmStallSafe: async () =>
				!!active && (await protocol.confirmStallSafe!(active.state)),
		}),
		async interrupt() {
			const turn = active;
			if (!turn) return;
			turn.interrupted = true;
			signalGroup(turn.pid, "SIGTERM");
			setTimeout(() => {
				if (active === turn && alive(turn.pid))
					signalGroup(turn.pid, "SIGKILL");
			}, 2000).unref();
		},
		async recover(marker) {
			if (closed) throw new Error("Agent session is closed");
			const base = turnFile(marker);
			let files: Turn["files"];
			let pid: number;
			try {
				files = JSON.parse(readFileSync(`${base}.turn`, "utf8"));
			} catch {
				return "absent";
			}
			try {
				pid = Number(readFileSync(`${base}.pid`, "utf8"));
			} catch {
				return "unknown";
			}
			let output = "";
			try {
				output = readFileSync(files.stdout, "utf8");
			} catch {}
			if (!Number.isSafeInteger(pid) || pid <= 1 || (!output && !alive(pid)))
				return "unknown";
			if (!finished.has(`${sessionId}:${base.slice(-32)}`))
				watch(marker, pid, files, false);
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

/** Setup is idempotent per key: a retry after a deadline joins the same allocation. */
export function idempotentSetup<T>(label: string, timeoutMs: number) {
	const opening = new Map<string, Promise<T>>();
	return async (key: string, run: () => Promise<T>) => {
		let pending = opening.get(key);
		if (!pending) {
			pending = run();
			opening.set(key, pending);
			const current = pending;
			void current.catch(() => {
				if (opening.get(key) === current) opening.delete(key);
			});
		}
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			return await Promise.race([
				pending,
				new Promise<never>((_, reject) => {
					timer = setTimeout(
						() =>
							reject(
								new AgentUnavailable(
									`${label} setup timed out; the same allocation continues and is not repeated`,
								),
							),
						timeoutMs,
					);
				}),
			]);
		} finally {
			clearTimeout(timer);
		}
	};
}
