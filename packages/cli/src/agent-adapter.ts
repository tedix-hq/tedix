import type { LaneObservation } from "./lane-telemetry";

export interface AgentCapabilities {
	resume: "none" | "reload" | "native";
	interrupt: boolean;
	steering: boolean;
	longLivedProcess: boolean;
	pushesStatus: boolean;
	/** Turn snapshots provide the current provider activity signal. */
	reportsTurnLiveness?: boolean;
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
	| "session_store_unavailable"
	| "transport_interrupted"
	| "provider_process_exited"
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

export interface AgentTurnTelemetry {
	/** Local receipt reference only. Never include in reported telemetry. */
	nativeUsageSession?: string;
	usage: LaneObservation["usage"];
	usageSamples?: NonNullable<LaneObservation["usageSamples"]>;
	tools: Record<string, number>;
	turns: number;
}

export type AgentEvent =
	| {
			type: "session_status";
			status: "ready" | "running" | "waiting" | "closed";
	  }
	| {
			type: "turn_snapshot";
			turnId: string;
			telemetry: AgentTurnTelemetry;
			liveness: { progress: string; busy: boolean };
	  }
	| { type: "turn_observation_lost"; turnId: string; message: string }
	| { type: "turn_started"; marker: string; turnId: string }
	| { type: "activity"; turnId: string }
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
			reasoningTokens?: number;
			cacheWriteTokens?: number;
			model?: string;
	  }
	| {
			type: "turn_terminal";
			turnId: string;
			status: "completed" | "interrupted";
			/** The adapter found this terminal status while recovering a saved turn. */
			recovered?: true;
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
	pending?: { marker: string; turnId?: string; replayed?: true };
}

export interface AgentOpenSession {
	/** Stable across retries of one setup operation. */
	setupId?: string;
	title?: string;
	cwd: string;
	model?: string;
	settings: Record<string, string | boolean>;
	resume?: AgentSessionSnapshot;
}

export interface AgentTurn {
	text: string;
	marker: string;
	/** A continuation sent after loading an interrupted turn. */
	replayed?: true;
	outputSchema?: object;
}

export interface AgentSession {
	/** One consumer. Closing detaches observation; it does not cancel provider work. */
	events: AsyncIterable<AgentEvent>;
	identity?: {
		provider: string;
		model: string;
		version: string;
		link?: string;
	};
	isIdle?(): Promise<boolean>;
	/** True only if this failed turn is still the latest and the session is idle. */
	canContinueTurn?(turnId: string): Promise<boolean>;
	/** Read once. True when the observed turn is no longer running or the session is gone. */
	isTurnStopped?(): Promise<boolean>;
	startTurn(turn: AgentTurn): Promise<void>;
	steer?(turn: AgentTurn): Promise<boolean>;
	interrupt?(): Promise<void>;
	/** Local process whose descendants can perform work for the turn. */
	turnProcessId?(): number | undefined;
	/** True only when the provider confirms the active turn has no open work. */
	confirmStallSafe?(): Promise<boolean>;
	/** True when the confirmed stall is the provider not responding, not the agent. */
	stalledByOutage?(): boolean;
	/**
	 * "resend" authorizes the caller to checkpoint and send a continuation.
	 * "absent" means the provider holds nothing from the send. A slow provider
	 * may still apply it, so read again after a pause before sending once more.
	 */
	recover(
		marker: string,
		turnId?: string,
		replayed?: true,
	): Promise<"delivered" | "absent" | "unknown" | "resend">;
	snapshot(): AgentSessionSnapshot;
	close(): Promise<void>;
}

export interface AgentAdapter {
	capabilities(): AgentCapabilities;
	probe(): Promise<AgentProbe>;
	/** Setup must be idempotent for a supplied setupId or resume.sessionId. Never sends a turn. */
	openSession(options: AgentOpenSession): Promise<AgentSession>;
	/** Observe an existing external session without changing its launch settings. */
	attachSession?(sessionId: string): Promise<AgentSession>;
}
