/**
 * Shared state and controller types for the ink REPL screen
 * (`ink-repl.tsx`) and the bridge that drives it (`ink-bridge.ts`).
 */

import type { ActivityDisplayMode, RunState } from "./live-panel-types";
import type { ConnectionStatus } from "./operator/connection-status";
import type { TurnLivenessLevel } from "./operator/turn-liveness";

// ── Transcript item (committed, write-once) ──────────────────────────────────

export interface TranscriptItem {
	id: string;
	/** Label: "you", "kernel", "error", or a tedi name. */
	speaker: string;
	lines: string[];
}

export interface SessionPickerItem {
	id: string;
	title: string;
	lastMessageAt?: string;
}

export interface SessionPickerState {
	items: SessionPickerItem[];
	currentConversationId: string;
}

export interface ApprovalPromptState {
	homeRunId: string;
	targetLabel: string;
	detail: string;
	reason?: string;
	scope: string;
	scopeLabel: string;
	resolving: boolean;
}

export interface QuestionPromptState {
	homeRunId: string;
	prompt: string;
	options: Array<{ label: string; value: string }>;
	resolving: boolean;
}

// ── Controller interface (wired by index.ts) ─────────────────────────────────

/**
 * External interface injected into the REPL.
 *
 * index.ts creates a ReplController wrapping dispatchNonBlockingLine,
 * backgroundSettle, the InFlightRegistry, and the LiveActivityPanel data.
 * The REPL calls these methods and subscribes to state updates via onUpdate.
 */
export interface ReplController {
	/** Prompt prefix — the composer caret (e.g. "› "). */
	buildPrompt(): string;

	/**
	 * Dispatch one input line. Returns:
	 *   "exit"       → quit
	 *   "dispatched" → non-blocking send; panel/settled will update via onUpdate
	 *   "handled"    → slash command handled inline
	 *   lines[]      → blocking result lines to commit to transcript immediately
	 */
	dispatch(line: string): Promise<"exit" | "dispatched" | "handled" | string[]>;

	/**
	 * Subscribe to panel/streaming state updates (called by the active-state
	 * animation ticker AND
	 * by backgroundSettle when a run settles). The REPL re-renders on each call.
	 */
	onUpdate(handler: (state: ReplState) => void): () => void;

	/** True when the REPL should quit (e.g. registry.count===0 after /exit). */
	shouldExit(): boolean;

	/** Wait for all in-flight runs to settle (called on Ctrl-D / /exit). */
	waitAll(): Promise<void>;

	/**
	 * Interrupt the foreground (most-recently-started) in-flight run — bound
	 * to Esc. No-ops when nothing is in flight; the run settles normally as
	 * "canceled" afterward through the existing poller/settle machinery.
	 */
	interruptForeground(): Promise<void>;
	/** Active foreground run, used to queue instead of accidentally forking. */
	foregroundRun(): { homeRunId: string; label: string } | null;
	/** Send an in-progress correction to the foreground Home run. */
	steerForeground(instruction: string): Promise<boolean>;
	/** Change how much nested tool/delegation activity is visible. */
	setActivityMode(mode: ActivityDisplayMode): void;
	cycleActivityMode(): void;

	/** Close the active session picker without changing conversations. */
	dismissSessionPicker(): void;

	/** Close the picker and resume the selected Home conversation. */
	selectSession(conversationId: string): Promise<void>;

	/** Leave a pending approval parked and restore the composer. */
	dismissApproval(): void;

	/** Resolve the active approval without creating a second inference turn. */
	respondApproval(
		decision: "approve" | "reject",
		rememberForSession: boolean,
	): Promise<void>;
	/** Leave an ask_human prompt unanswered and restore the composer. */
	dismissQuestion(): void;
	/** Answer an ask_human prompt as the next durable Home turn. */
	respondQuestion(answer: string): Promise<void>;
}

/** Explicit remote-turn boundary shown by the dynamic Ink surface. */
export type ReplLifecycle = "idle" | "contacting_home" | "awaiting_settlement";

/** Full render state pushed to the REPL by the controller. */
export interface ReplState {
	/** Current in-flight runs for the live panel. */
	panelStates: RunState[];
	/** Settled transcript items to commit since last update. */
	pendingCommits: TranscriptItem[];
	/** In-flight spinner frame index (0–9). */
	frameIndex: number;
	/** Current timestamp for elapsed-time rendering. */
	now: number;
	/** Pending "thinking" start time (null = not thinking) + the verb to show. */
	thinkingSince: number | null;
	thinkingLabel: string;
	/** Typed current remote-turn boundary; idle when no turn is pending. */
	lifecycle: ReplLifecycle;
	/** Shared live → slow → stuck turn-liveness verdict + elapsed since start. */
	liveness: TurnLivenessLevel;
	livenessElapsedMs: number;
	/** Kernel transport state for the unhealthy-only indicator above the composer. */
	connection: ConnectionStatus;
	/** Interactive /sessions picker; null outside that modal interaction. */
	sessionPicker: SessionPickerState | null;
	/** Inline approval interaction; owns keyboard input while present. */
	approvalPrompt: ApprovalPromptState | null;
	/** Kernel ask_human interaction; owns keyboard input while present. */
	questionPrompt: QuestionPromptState | null;
	/** Nested tool/delegation verbosity for the dynamic live panel. */
	activityMode: ActivityDisplayMode;
	/**
	 * Monotonic clear-screen request counter (/new). When it advances,
	 * the REPL wipes the terminal + transcript back to the banner — same as
	 * Ctrl-L — before appending this state's pendingCommits.
	 */
	clearScreenSeq: number;
	/** Lines written after the banner in the same clear-screen frame. */
	clearScreenLines: string[];
}

/** Live (non-transcript) part of ReplState held by the REPL screen. */
export type ReplLiveState = Omit<
	ReplState,
	"pendingCommits" | "clearScreenLines" | "clearScreenSeq"
>;

/** Transcript and live state share one React snapshot (see ink-repl.tsx). */
export interface ReplRenderState {
	transcript: TranscriptItem[];
	live: ReplLiveState;
}
