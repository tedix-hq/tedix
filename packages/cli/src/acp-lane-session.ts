import type { AgentEvent, AgentSession } from "./agent-adapter";
import { AcpAgentAdapter } from "./acp-agent-adapter";
import type { AcpAgentRow } from "./acp-agent-row";
import { AgentRuntime, type StallCallbacks } from "./agent-runtime";
import { rmSync } from "node:fs";
import type { LoopbackOtlpServer } from "./loopback-otlp-server";

/** The dispatcher owns this across host turns, under one admitted Attempt. */
export interface AcpLaneState {
	key?: string;
	directory?: string;
	session?: AcpLaneSession;
	telemetry?: LoopbackOtlpServer;
	closing?: Promise<void>;
}

export function closeAcpLaneState(state: AcpLaneState) {
	return (state.closing ??= (async () => {
		try {
			await state.session?.close();
		} finally {
			await state.telemetry?.close();
			if (state.directory)
				rmSync(state.directory, { recursive: true, force: true });
			state.session = undefined;
			state.telemetry = undefined;
			state.directory = undefined;
		}
	})());
}

/** A lane's follow-up turns share their process, session, and event consumer. */
export class AcpLaneSession {
	private adapter: AcpAgentAdapter;
	private runtime: AgentRuntime;
	private session?: AgentSession;
	private events?: AsyncIterator<AgentEvent>;
	private closed = false;
	constructor(
		private row: AcpAgentRow,
		private options: {
			cwd: string;
			env: NodeJS.ProcessEnv;
			sessionId: string;
			model?: string;
			permissionMode?: string;
			effort?: string;
		},
	) {
		this.adapter = new AcpAgentAdapter(row, { env: options.env });
		this.runtime = new AgentRuntime(this.adapter);
	}
	async turn(
		text: string,
		onEvent: (event: AgentEvent) => void,
		callbacks: {
			onSpawn?: (pid: number) => void;
			onStderr?: (chunk: Buffer) => void;
			canStart?: () => boolean;
			stall?: StallCallbacks;
			bindSession: (id: string) => Promise<void>;
		},
	) {
		if (this.closed) throw new Error("ACP lane session is closed");
		const previous = this.session
			? this.adapter.metadata(this.session).child
			: undefined;
		if (
			previous &&
			(previous.exitCode !== null || previous.signalCode !== null)
		) {
			await this.closeConnection();
			this.adapter = new AcpAgentAdapter(this.row, { env: this.options.env });
			this.runtime = new AgentRuntime(this.adapter);
			this.session = undefined;
			this.events = undefined;
		}
		if (!this.session) {
			const settings: Record<string, string | boolean> = this.options
				.permissionMode
				? { permissionMode: this.options.permissionMode }
				: {};
			if (this.options.effort) settings.effort = this.options.effort;
			this.session = await this.runtime.openSession({
				cwd: this.options.cwd,
				model: this.options.model,
				settings,
				resume: {
					version: 1,
					sessionId: this.options.sessionId,
					cwd: this.options.cwd,
					model: this.options.model,
					settings,
				},
			});
			this.events = this.session.events[Symbol.asyncIterator]();
		}
		const child = this.adapter.metadata(this.session).child;
		if (callbacks.onStderr) child?.stderr.on("data", callbacks.onStderr);
		this.runtime.watchSession(this.session, callbacks.stall);
		try {
			if (callbacks.canStart && !callbacks.canStart())
				throw new Error("ACP turn is no longer admitted");
			const id = this.session.snapshot().sessionId;
			await callbacks.bindSession(id);
			if (this.closed || (callbacks.canStart && !callbacks.canStart()))
				throw new Error("ACP turn is no longer admitted");
			this.options.sessionId = id;
			await this.runtime.startTurn(
				this.session,
				{ text, marker: crypto.randomUUID() },
				async () => {},
			);
			if (child?.pid) callbacks.onSpawn?.(child.pid);
			for (;;) {
				const next = await this.events!.next();
				if (next.done)
					throw new Error("ACP stream ended without a turn result");
				onEvent(next.value);
				if (next.value.type === "turn_terminal") return next.value;
			}
		} finally {
			this.runtime.watchSession(this.session, undefined);
			if (callbacks.onStderr) child?.stderr.off("data", callbacks.onStderr);
		}
	}

	cancel() {
		return this.session?.interrupt
			? this.session.interrupt()
			: this.adapter.shutdown();
	}
	private async closeConnection() {
		await this.adapter.shutdown();
		await this.events?.return?.();
	}
	close() {
		this.closed = true;
		return this.closeConnection();
	}
}
