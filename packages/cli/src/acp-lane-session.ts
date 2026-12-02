import type { AgentEvent, AgentSession } from "./agent-adapter";
import { AcpAgentAdapter, type AcpAgentRow } from "./acp-agent-adapter";
import { AgentRuntime } from "./agent-runtime";

/** A lane's follow-up turns share their process, session, and event consumer. */
export class AcpLaneSession {
	private adapter: AcpAgentAdapter;
	private runtime: AgentRuntime;
	private session?: AgentSession;
	private events?: AsyncIterator<AgentEvent>;
	constructor(
		row: AcpAgentRow,
		private options: {
			cwd: string;
			env: NodeJS.ProcessEnv;
			sessionId: string;
			model?: string;
			permissionMode?: string;
			effort?: string;
			onSpawn?: (pid: number) => void;
			onStderr?: (chunk: Buffer) => void;
		},
	) {
		this.adapter = new AcpAgentAdapter(row, { env: options.env });
		this.runtime = new AgentRuntime(this.adapter);
	}
	async turn(text: string, onEvent: (event: AgentEvent) => void) {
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
			if (this.session.snapshot().sessionId !== this.options.sessionId)
				throw new Error(
					"ACP native identity differs from the admitted session",
				);
			const child = this.adapter.metadata(this.session).child;
			if (this.options.onStderr)
				child?.stderr.on("data", this.options.onStderr);
			if (child?.pid) this.options.onSpawn?.(child.pid);
			this.events = this.session.events[Symbol.asyncIterator]();
		}
		await this.runtime.startTurn(
			this.session,
			{ text, marker: crypto.randomUUID() },
			async () => {},
		);
		for (;;) {
			const next = await this.events!.next();
			if (next.done) throw new Error("ACP stream ended without a turn result");
			onEvent(next.value);
			if (next.value.type === "turn_terminal") return next.value;
		}
	}
	cancel() {
		return this.session ? this.session.interrupt?.() : this.adapter.shutdown();
	}
	close() {
		return this.adapter.shutdown();
	}
}
