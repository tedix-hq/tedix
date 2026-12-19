import type {
	ReplLifecycle,
	ReplState,
	TranscriptItem,
} from "./ink-repl-types";
import { FRAMES } from "./live-panel-render";
import type { ActivityDisplayMode, RunState } from "./live-panel-types";
import type { ConnectionStatus } from "./operator/connection-status";
import { classifyTurnLiveness } from "./operator/turn-liveness";

type UpdateHandler = (state: ReplState) => void;

// Banners, command echoes, operator input, and CLI acknowledgments do not
// settle the pending turn. Answers and terminal errors do.
const NON_ANSWER_SPEAKERS = new Set(["banner", "output", "you", "system"]);

const LIFECYCLE_LABELS: Record<Exclude<ReplLifecycle, "idle">, string> = {
	contacting_home: "Contacting Home",
	awaiting_settlement: "Waiting for Home run",
};

/** Builds REPL snapshots and delivers one-shot transcript changes. */
export class InkBridgeFrame {
	#handlers = new Set<UpdateHandler>();
	#pendingCommits: TranscriptItem[] = [];
	#seq = 0;
	#clearScreenSeq = 0;
	#clearScreenLines: string[] = [];
	#frameIndex = 0;
	#thinkingSince: number | null = null;
	#thinkingLabel = "Thinking";
	#lifecycle: ReplLifecycle = "idle";
	#lastActivityAt = 0;
	#connection: ConnectionStatus = "connected";
	#activityMode: ActivityDisplayMode = "compact";

	constructor(
		private readonly getPanelStates: () => RunState[],
		private readonly getPromptState: () => Pick<
			ReplState,
			"sessionPicker" | "approvalPrompt" | "questionPrompt"
		>,
	) {}

	tick(): void {
		// Publishing while idle would repaint the entire dynamic area.
		if (this.#thinkingSince === null && this.getPanelStates().length === 0) {
			return;
		}
		this.#frameIndex = (this.#frameIndex + 1) % FRAMES.length;
		this.publish();
	}

	onUpdate(handler: UpdateHandler): () => void {
		this.#handlers.add(handler);
		return () => this.#handlers.delete(handler);
	}

	startThinking(
		lifecycle: Exclude<ReplLifecycle, "idle">,
		label?: string,
	): void {
		if (this.#thinkingSince === null) {
			this.#thinkingSince = Date.now();
			this.#lastActivityAt = this.#thinkingSince;
		}
		this.#lifecycle = lifecycle;
		this.#thinkingLabel = label ?? LIFECYCLE_LABELS[lifecycle];
		this.publish();
	}

	finishThinking(): void {
		if (this.#thinkingSince === null) return;
		this.resetThinking();
		this.publish();
	}

	/** Clear pending state without publishing an intermediate frame. */
	resetThinking(): void {
		this.#thinkingSince = null;
		this.#lastActivityAt = 0;
		this.#lifecycle = "idle";
	}

	markActivity(): void {
		if (this.#thinkingSince !== null) this.#lastActivityAt = Date.now();
	}

	setConnection(status: ConnectionStatus): void {
		if (this.#connection === status) return;
		this.#connection = status;
		this.publish();
	}

	setActivityMode(mode: ActivityDisplayMode): void {
		if (this.#activityMode === mode) return;
		this.#activityMode = mode;
		this.publish();
	}

	cycleActivityMode(): void {
		const modes: ActivityDisplayMode[] = ["compact", "full", "errors"];
		const index = modes.indexOf(this.#activityMode);
		this.setActivityMode(modes[(index + 1) % modes.length] ?? "compact");
	}

	clearTranscript(lines: string[]): void {
		this.#clearScreenSeq++;
		this.#clearScreenLines = lines.flatMap((line) => line.split("\n"));
		this.publish();
	}

	commitLines(speaker: string, lines: string[]): void {
		if (lines.length === 0) return;
		if (!NON_ANSWER_SPEAKERS.has(speaker)) this.resetThinking();
		this.appendTranscript(speaker, lines);
	}

	appendTranscript(speaker: string, lines: string[]): void {
		this.#pendingCommits.push({
			id: `b${(this.#seq++).toString()}`,
			speaker,
			// Each array entry must be one rendered line to preserve the gutter.
			lines: lines.flatMap((line) => line.split("\n")),
		});
		this.publish();
	}

	publish(): void {
		const now = Date.now();
		const state: ReplState = {
			panelStates: this.getPanelStates(),
			pendingCommits: this.#pendingCommits,
			frameIndex: this.#frameIndex,
			now,
			thinkingSince: this.#thinkingSince,
			thinkingLabel: this.#thinkingLabel,
			lifecycle: this.#lifecycle,
			liveness:
				this.#thinkingSince !== null
					? classifyTurnLiveness(this.#lastActivityAt, now)
					: "live",
			livenessElapsedMs:
				this.#thinkingSince !== null
					? Math.max(0, now - this.#thinkingSince)
					: 0,
			connection: this.#connection,
			...this.getPromptState(),
			activityMode: this.#activityMode,
			clearScreenSeq: this.#clearScreenSeq,
			clearScreenLines: this.#clearScreenLines,
		};
		// Drain before notifying subscribers, which may publish another frame.
		this.#pendingCommits = [];
		this.#clearScreenLines = [];
		for (const handler of this.#handlers) {
			handler(state);
		}
	}
}
