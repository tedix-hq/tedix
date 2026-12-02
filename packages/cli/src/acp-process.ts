import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { isRecord } from "@tedix/api-contract/utils/is-record";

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
	const child = spawn(argv[0]!, argv.slice(1), {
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
	const write = (value: unknown) =>
		child.stdin.write(JSON.stringify(value) + "\n");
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
				write({ jsonrpc: "2.0", id, method, params });
			});
		},
		notify(method, params) {
			if (!ended) write({ jsonrpc: "2.0", method, params });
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
		let message: Record<string, unknown>;
		try {
			const parsed = JSON.parse(line);
			if (!isRecord(parsed)) return;
			message = parsed;
		} catch {
			fail(new Error("Invalid ACP JSON-RPC message"));
			void connection.stop();
			return;
		}
		if (typeof message.method === "string") {
			const params = isRecord(message.params) ? message.params : {};
			if (message.id !== undefined) {
				void Promise.resolve()
					.then(() => {
						if (!connection.onRequest)
							throw new Error("ACP client method is unsupported");
						return connection.onRequest(message.method as string, params);
					})
					.then(
						(result) => {
							if (!ended) write({ jsonrpc: "2.0", id: message.id, result });
						},
						(error) => {
							if (!ended)
								write({
									jsonrpc: "2.0",
									id: message.id,
									error: { code: -32601, message: String(error) },
								});
						},
					);
			} else connection.onNotification?.(message.method, params);
			return;
		}
		if (typeof message.id !== "number") return;
		const request = pending.get(message.id);
		if (!request) return;
		pending.delete(message.id);
		if (message.error) request.reject(new Error(JSON.stringify(message.error)));
		else if (isRecord(message.result)) request.resolve(message.result);
		else request.reject(new Error("Malformed ACP response"));
	});
	return connection;
}
