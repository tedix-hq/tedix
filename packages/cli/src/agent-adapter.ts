export interface AgentCapabilities {
	resume: "none" | "reload" | "native";
	interrupt: boolean;
	steering: boolean;
	longLivedProcess: boolean;
	pushesStatus: boolean;
	terminalStatusQuality: "strong" | "weak";
	approvals: boolean;
}

export interface AgentProbe {
	installed: boolean;
	/** null means the adapter cannot establish this fact. */
	signedIn: boolean | null;
	models: string[] | null;
	quota: Array<{
		model: string;
		remainingPercent: number;
		retryAt?: number;
	}> | null;
}

export type AgentFailureKind =
	| "auth"
	| "quota"
	| "rate_limit"
	| "unavailable"
	| "transient"
	| "invalid"
	| "fatal";

export interface AgentFailure {
	kind: AgentFailureKind;
	retryable: boolean;
	retryAt?: number;
	phase: "setup" | "turn";
	message: string;
}

export type AgentEvent =
	| {
			type: "session_status";
			status: "ready" | "running" | "waiting" | "closed";
	  }
	| { type: "turn_started"; marker: string; turnId: string }
	| {
			type: "message";
			turnId: string;
			role: string;
			text: string;
			phase?: string;
	  }
	| { type: "item"; turnId: string; id: string; text: string }
	| { type: "subagent"; turnId: string; id: string; status: "open" | "closed" }
	| {
			type: "tool";
			turnId: string;
			id: string;
			status: "open" | "closed";
			name: string;
			kind?: string;
			input?: Record<string, unknown>;
	  }
	| {
			type: "request";
			turnId: string;
			id: string;
			status: "pending" | "resolved";
	  }
	| {
			type: "usage";
			turnId: string;
			inputTokens: number;
			outputTokens: number;
			cachedInputTokens?: number;
	  }
	| {
			type: "turn_terminal";
			turnId: string;
			status: "completed" | "interrupted";
	  }
	| {
			type: "turn_terminal";
			turnId: string;
			status: "failed";
			failure: AgentFailure;
	  };

/** JSON only: snapshots must survive a process restart without credentials. */
export interface AgentSessionSnapshot {
	version: 1;
	sessionId: string;
	cwd: string;
	model?: string;
	settings: Record<string, string | boolean>;
	pending?: { marker: string; turnId?: string };
}

export interface AgentOpenSession {
	/** Stable across retries of one setup operation. */
	setupId?: string;
	cwd: string;
	model?: string;
	settings: Record<string, string | boolean>;
	resume?: AgentSessionSnapshot;
}

export interface AgentTurn {
	text: string;
	marker: string;
	outputSchema?: object;
}

export interface AgentSession {
	/** One consumer. Closing detaches observation; it does not cancel provider work. */
	events: AsyncIterable<AgentEvent>;
	startTurn(turn: AgentTurn): Promise<void>;
	steer?(turn: AgentTurn): Promise<boolean>;
	interrupt?(): Promise<void>;
	/** True only when the provider confirms the active turn has no open work. */
	confirmStallSafe?(): Promise<boolean>;
	/** unknown is not permission to send again. */
	recover(
		marker: string,
		turnId?: string,
	): Promise<"delivered" | "absent" | "unknown">;
	snapshot(): AgentSessionSnapshot;
	close(): Promise<void>;
}

export interface AgentAdapter {
	capabilities(): AgentCapabilities;
	probe(): Promise<AgentProbe>;
	/** Setup must be idempotent for a supplied setupId or resume.sessionId. Never sends a turn. */
	openSession(options: AgentOpenSession): Promise<AgentSession>;
}
