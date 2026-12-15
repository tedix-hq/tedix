import { AgentUnavailable } from "../../agent-unavailable";
import { z } from "zod";

/**
 * T3 was too slow or unreachable to answer. The thread itself may be fine, so
 * callers retry instead of treating the run as lost.
 */
export class T3Unavailable extends AgentUnavailable {}

/** One T3 call ran past its wait; the message names the call and the wait. */
export class T3Slow extends T3Unavailable {
	constructor(
		readonly call: string,
		readonly waitedMs: number,
		tries = 1,
	) {
		super(
			`T3 server did not answer ${call} within ${waitedMs / 1000} s${tries > 1 ? ` (${tries} tries)` : ""}`,
		);
	}
}

const requestTimeout = 15_000;
const pingInterval = 30_000;
/** Any frame proves the socket is alive; only this much total silence ends it. */
const silenceTimeout = 90_000;
/** Close an unused socket so short-lived processes can exit. */
const idleClose = 30_000;
const maxConnectBackoff = 60_000;

/**
 * Call `expire` once `ms` of this process's own free time has passed without
 * an answer. A runner busy with its own work can hold its event loop for many
 * seconds while T3 has already answered; a plain timer then fires first and
 * blames T3. Here a late tick counts only the time it asked for, and the
 * final check yields once so an answer that arrived during a stall is read.
 */
export function answerDeadline(ms: number, expire: () => void, step = 1_000) {
	let remaining = ms;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let immediate: ReturnType<typeof setImmediate> | undefined;
	const arm = () => {
		const wait = Math.min(step, remaining);
		const armedAt = Date.now();
		timer = setTimeout(() => {
			remaining -= Math.min(Date.now() - armedAt, wait);
			if (remaining > 0) arm();
			else immediate = setImmediate(expire);
		}, wait);
	};
	arm();
	return () => {
		clearTimeout(timer);
		if (immediate) clearImmediate(immediate);
	};
}

const runId = z.string().max(200);
/**
 * Shells, monitors and other tasks the provider started in the background and
 * that have not ended yet. T3 starts a new run on the thread when one ends. A
 * row T3 changed shape for counts as none.
 */
export const pendingBackgroundTasksSchema = z
	.array(z.object({ taskId: z.string().max(200) }))
	.optional()
	.catch(undefined);
const shellThreadSchema = z.object({
	id: z.string().max(200),
	status: z.string(),
	activeRunId: runId.nullable(),
	latestRunId: runId.nullable(),
	worktreePath: z.string().nullable(),
	providerInstanceId: z.string(),
	runtimeMode: z.string().optional(),
	modelSelection: z.object({ model: z.string() }),
	pendingRuntimeRequest: z
		.object({ blocking: z.boolean().optional() })
		.nullable(),
	pendingBackgroundTasks: pendingBackgroundTasksSchema,
	lastError: z.string().nullish(),
});
export type T3ShellThread = z.infer<typeof shellThreadSchema>;

/** Name what T3 answered, so a refusal under load is not a bare "refused". */
function refusal(exit: unknown) {
	let cause = "";
	try {
		cause = JSON.stringify(exit) ?? "";
	} catch {
		// An unprintable answer has no cause to show.
	}
	cause = cause.slice(0, 400);
	if (/Failed to execute statement/i.test(cause)) {
		console.error(`[t3] request failed in T3's store: ${cause}`);
		return new T3Unavailable(`T3 server could not store the request: ${cause}`);
	}
	return new Error(
		cause
			? `T3 server refused the request: ${cause}`
			: "T3 server refused the request",
	);
}

type Pending = {
	resolve: (value: unknown) => void;
	reject: (error: Error) => void;
	cancel: () => void;
};

export type T3ConnectionDeps = {
	/** Resolve the loopback WebSocket endpoint of the running T3 server. */
	endpoint(): Promise<URL>;
	/** Issue a bearer for this connection; T3 closes the socket when it expires. */
	issue(): Promise<{ sessionId: string; token: string }>;
	revoke(sessionId: string): Promise<void>;
};

/**
 * One authenticated socket to T3 per process, shared by every thread this
 * runner watches: requests are multiplexed by id, and one shell subscription
 * keeps a pushed cache of every thread's status, so nothing polls per thread.
 */
export class T3Connection {
	private socket: WebSocket | undefined;
	private connecting: Promise<WebSocket> | undefined;
	private auth: { sessionId: string; token: string } | undefined;
	private issuing: Promise<{ sessionId: string; token: string }> | undefined;
	private readonly pending = new Map<string, Pending>();
	private nextId = 0;
	private readonly shell = new Map<string, T3ShellThread>();
	private shellLive = false;
	private lastFrameAt = 0;
	private nextConnectAt = 0;
	private connectBackoff = 1_000;
	private pinger: ReturnType<typeof setInterval> | undefined;
	private idleTimer: ReturnType<typeof setTimeout> | undefined;
	private holders = 0;

	constructor(private readonly deps: T3ConnectionDeps) {}

	/** Keep the socket open while a caller watches threads. */
	hold() {
		this.holders++;
		clearTimeout(this.idleTimer);
		let released = false;
		return () => {
			if (released) return;
			released = true;
			this.holders--;
			this.scheduleIdleClose();
		};
	}

	/** The pushed status of a thread, if the shell stream is live and has it. */
	thread(threadId: string) {
		return this.shellLive ? this.shell.get(threadId) : undefined;
	}

	/** Wait briefly for the first pushed snapshot; false when T3 is not ready. */
	async waitLive(ms: number) {
		try {
			await this.connect();
		} catch {
			return false;
		}
		const end = Date.now() + ms;
		while (!this.shellLive && this.socket && Date.now() < end)
			await new Promise((done) => setTimeout(done, 100));
		return this.shellLive;
	}

	async request(tag: string, payload: object): Promise<unknown> {
		const socket = await this.connect();
		const id = `r${++this.nextId}`;
		clearTimeout(this.idleTimer);
		try {
			return await new Promise<unknown>((resolve, reject) => {
				const cancel = answerDeadline(requestTimeout, () => {
					this.pending.delete(id);
					reject(new T3Slow(tag, requestTimeout));
				});
				this.pending.set(id, { resolve, reject, cancel });
				socket.send(
					JSON.stringify({ _tag: "Request", id, tag, payload, headers: [] }),
				);
			});
		} finally {
			this.scheduleIdleClose();
		}
	}

	/** Open the socket if needed; failures back off instead of hammering T3. */
	connect(): Promise<WebSocket> {
		if (this.socket) return Promise.resolve(this.socket);
		if (this.connecting) return this.connecting;
		if (Date.now() < this.nextConnectAt)
			return Promise.reject(
				new T3Unavailable("T3 connection is backing off after a failure"),
			);
		this.connecting = this.open()
			.then((socket) => {
				this.connectBackoff = 1_000;
				return socket;
			})
			.catch((error: unknown) => {
				this.nextConnectAt = Date.now() + this.connectBackoff;
				this.connectBackoff = Math.min(
					this.connectBackoff * 2,
					maxConnectBackoff,
				);
				throw error;
			})
			.finally(() => {
				this.connecting = undefined;
			});
		return this.connecting;
	}

	/**
	 * Close the socket. The bearer stays for the next connection unless
	 * `revoke` is set: issuing one spawns the T3 CLI, which a busy T3 may not
	 * answer, so a dispatcher reuses one bearer across runs.
	 */
	close({ revoke = true }: { revoke?: boolean } = {}) {
		clearTimeout(this.idleTimer);
		const socket = this.socket;
		this.drop("T3 connection closed");
		socket?.close();
		if (!revoke) return;
		const auth = this.auth;
		this.auth = undefined;
		if (auth) void this.deps.revoke(auth.sessionId).catch(() => {});
	}

	/** This connection's bearer, issued once and reused until T3 rejects it. */
	async bearer() {
		if (!this.auth) {
			this.issuing ??= this.deps.issue().finally(() => {
				this.issuing = undefined;
			});
			this.auth = await this.issuing;
		}
		return this.auth.token;
	}

	/** A rejected upgrade usually means the bearer expired or was revoked. */
	rejected(token: string) {
		if (this.auth?.token === token) this.auth = undefined;
	}

	private async open() {
		const endpoint = await this.deps.endpoint();
		const token = await this.bearer();
		return new Promise<WebSocket>((resolve, reject) => {
			const socket = new WebSocket(endpoint, {
				headers: { Authorization: `Bearer ${token}` },
			});
			const opening = answerDeadline(requestTimeout, () => {
				socket.close();
				reject(new T3Unavailable("T3 server did not accept the connection"));
			});
			socket.onopen = () => {
				opening();
				this.socket = socket;
				this.lastFrameAt = Date.now();
				this.shell.clear();
				this.shellLive = false;
				socket.send(
					JSON.stringify({
						_tag: "Request",
						id: "shell",
						tag: "orchestration.subscribeShell",
						payload: { omitOlderSettled: true },
						headers: [],
					}),
				);
				this.pinger = setInterval(() => this.ping(), pingInterval);
				(this.pinger as { unref?: () => void }).unref?.();
				resolve(socket);
			};
			socket.onmessage = ({ data }) => this.receive(String(data));
			socket.onerror = () => {
				opening();
				if (this.socket !== socket) {
					this.rejected(token);
					reject(new T3Unavailable("T3 server is unreachable"));
				}
			};
			socket.onclose = () => {
				opening();
				if (this.socket === socket)
					this.drop("T3 server closed the connection");
				else reject(new T3Unavailable("T3 server closed the connection"));
			};
		});
	}

	private ping() {
		const socket = this.socket;
		if (!socket) return;
		if (Date.now() - this.lastFrameAt > silenceTimeout) {
			this.drop(`T3 sent nothing for ${silenceTimeout / 1000} s`);
			socket.close();
			return;
		}
		socket.send(JSON.stringify({ _tag: "Ping" }));
	}

	private receive(data: string) {
		this.lastFrameAt = Date.now();
		let message: {
			_tag?: string;
			requestId?: string;
			exit?: { _tag?: string; value?: unknown };
			values?: unknown[];
		};
		try {
			message = JSON.parse(data);
		} catch {
			return;
		}
		if (message.requestId === "shell") {
			if (message._tag === "Chunk") {
				this.socket?.send(JSON.stringify({ _tag: "Ack", requestId: "shell" }));
				for (const item of message.values ?? []) this.applyShell(item);
			} else if (message._tag === "Exit") {
				// The stream ended; reads fall back until the next connection.
				this.shellLive = false;
			}
			return;
		}
		if (!message.requestId) return;
		const pending = this.pending.get(message.requestId);
		if (!pending || message._tag !== "Exit") return;
		this.pending.delete(message.requestId);
		pending.cancel();
		if (message.exit?._tag === "Success") pending.resolve(message.exit.value);
		else pending.reject(refusal(message.exit));
	}

	private applyShell(item: unknown) {
		if (!item || typeof item !== "object") return;
		const row = item as {
			kind?: string;
			snapshot?: { threads?: unknown[] };
			thread?: unknown;
			threadId?: string;
		};
		if (row.kind === "snapshot") {
			for (const thread of row.snapshot?.threads ?? []) this.putThread(thread);
			this.shellLive = true;
		} else if (row.kind === "thread.updated") this.putThread(row.thread);
		else if (row.kind === "thread.removed" && row.threadId)
			this.shell.delete(row.threadId);
		else if (row.kind === "snapshot-required") this.shellLive = false;
	}

	private putThread(value: unknown) {
		const parsed = shellThreadSchema.safeParse(value);
		if (parsed.success) this.shell.set(parsed.data.id, parsed.data);
	}

	private drop(reason: string) {
		clearInterval(this.pinger);
		this.pinger = undefined;
		this.socket = undefined;
		this.shellLive = false;
		for (const [id, pending] of this.pending) {
			pending.cancel();
			pending.reject(new T3Unavailable(reason));
			this.pending.delete(id);
		}
	}

	private scheduleIdleClose() {
		clearTimeout(this.idleTimer);
		if (this.holders > 0 || this.pending.size > 0) return;
		this.idleTimer = setTimeout(() => {
			if (this.holders === 0 && this.pending.size === 0)
				this.close({ revoke: false });
		}, idleClose);
		(this.idleTimer as { unref?: () => void }).unref?.();
	}
}
