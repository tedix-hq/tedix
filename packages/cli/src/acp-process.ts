import { heavyCommand } from "./utility-clamp";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { decodeAcpFrame, encodeAcpFrame } from "./acp-json-rpc";

export interface AcpConnection {
	call(
		method: string,
		params: Record<string, unknown>,
	): Promise<Record<string, unknown>>;
	notify(method: string, params: Record<string, unknown>): void;
	onNotification?: (method: string, params: Record<string, unknown>) => void;
	onRequest?: (
		method: string,
		params: Record<string, unknown>,
	) => Promise<unknown>;
	onExit?: (error: Error) => void;
	stop(): Promise<void>;
	child?: ChildProcessWithoutNullStreams;
}

/** One JSON-RPC connection; agent requests and responses have separate id spaces. */
export function acpProcess(
	command: string,
	args: string[],
	cwd: string,
	env: NodeJS.ProcessEnv,
	graceMs: number,
	sessionId?: string,
): AcpConnection {
	// Keep native identity in the group leader's argv for fenced orphan recovery.
	const argv = sessionId
		? [
				"/bin/sh",
				"-c",
				'trap \':\' TERM INT; "$@"; exit "$?"',
				sessionId,
				command,
				...args,
			]
		: [command, ...args];
	const child = spawn(...heavyCommand(argv[0]!, argv.slice(1), { cwd, env }), {
		cwd,
		env,
		stdio: ["pipe", "pipe", "pipe"],
		detached: true,
	});
	const lines = createInterface({ input: child.stdout });
	const pending = new Map<
		number,
		{
			resolve(value: Record<string, unknown>): void;
			reject(error: Error): void;
		}
	>();
	let sequence = 0;
	let ended = false;
	let stderr = "";
	child.stderr.on("data", (chunk) => {
		stderr = (stderr + chunk).slice(-2000);
	});
	const write = (message: Parameters<typeof encodeAcpFrame>[0]) =>
		child.stdin.write(encodeAcpFrame(message));
	const fail = (error: Error) => {
		if (ended) return;
		ended = true;
		for (const request of pending.values()) request.reject(error);
		pending.clear();
		connection.onExit?.(error);
	};
	const kill = (signal: NodeJS.Signals) => {
		try {
			if (child.pid) process.kill(-child.pid, signal);
		} catch {
			/* Already exited. */
		}
	};
	const closed = new Promise<void>((resolve) =>
		child.once("close", () => {
			lines.close();
			resolve();
		}),
	);
	const connection: AcpConnection = {
		child,
		call(method, params) {
			if (ended) return Promise.reject(new Error("ACP connection is closed"));
			return new Promise((resolve, reject) => {
				const id = ++sequence;
				pending.set(id, { resolve, reject });
				write({ id, method, params });
			});
		},
		notify(method, params) {
			if (!ended) write({ method, params });
		},
		async stop() {
			kill("SIGTERM");
			const timer = setTimeout(() => kill("SIGKILL"), graceMs);
			try {
				await closed;
			} finally {
				clearTimeout(timer);
			}
		},
	};
	child.on("error", fail);
	child.stdin.on("error", fail);
	child.on("exit", (code, signal) =>
		fail(new Error(`ACP process exited (${signal ?? code}): ${stderr}`)),
	);
	lines.on("line", (line) => {
		let frame: ReturnType<typeof decodeAcpFrame>;
		try {
			frame = decodeAcpFrame(line);
		} catch {
			fail(new Error("Invalid ACP JSON-RPC message"));
			void connection.stop();
			return;
		}
		if (!frame) return;
		if (frame.type === "notification") {
			connection.onNotification?.(frame.method, frame.params);
			return;
		}
		if (frame.type === "request") {
			void Promise.resolve()
				.then(() => {
					if (!connection.onRequest)
						throw new Error("ACP client method is unsupported");
					return connection.onRequest(frame.method, frame.params);
				})
				.then(
					(result) => {
						if (!ended) write({ id: frame.id, result });
					},
					(error) => {
						if (!ended)
							write({
								id: frame.id,
								error: { code: -32601, message: String(error) },
							});
					},
				);
			return;
		}
		const request = pending.get(frame.id);
		if (!request) return;
		pending.delete(frame.id);
		if (frame.type === "error") request.reject(frame.error);
		else request.resolve(frame.result);
	});
	return connection;
}
