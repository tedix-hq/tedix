import type { ConversationPoller } from "./conversation-poller";
import { InkBridgeFrame } from "./ink-bridge-frame";
import {
	InkBridgePrompts,
	type InkPromptResolvers,
} from "./ink-bridge-prompts";
import type {
	ApprovalPromptState,
	QuestionPromptState,
	ReplController,
	ReplState,
	SessionPickerItem,
} from "./ink-repl-types";
import type { ActivityDisplayMode, RunState } from "./live-panel-types";
import type { ConnectionStatus } from "./operator/connection-status";

// Advance the decorative spinner and elapsed clock slowly to avoid flicker.
// Actual stream and panel changes still publish immediately.
export const INK_TICK_MS = 1_000;

/** Connects the Ink REPL to Home dispatch, in-flight runs, and the poller. */
export class InkReplBridge implements ReplController {
	readonly #getRegistryCount: () => number;
	readonly #getRegistryList: () => Array<{
		homeRunId: string;
		label: string;
		startedAt: number;
	}>;
	readonly #waitAll: () => Promise<void>;
	readonly #dispatch: (
		line: string,
	) => Promise<"exit" | "dispatched" | "handled">;
	readonly #cancel: (homeRunId: string, reason?: string) => Promise<unknown>;
	readonly #steer: (homeRunId: string, instruction: string) => Promise<unknown>;
	readonly #shouldShowThinking: (line: string) => boolean;
	readonly #thinkingLabelFor: (line: string) => string | undefined;

	readonly #frame: InkBridgeFrame;
	readonly #prompts: InkBridgePrompts;
	#ticker: ReturnType<typeof setInterval> | undefined;
	#poller: ConversationPoller | undefined;

	// A fast Home answer can land before the background poller attaches.
	// Buffer its deduplication markers so the first poll doesn't repeat it.
	#pendingSeenMessageIds = new Set<string>();
	#pendingSeenRunIds = new Set<string>();

	constructor(
		opts: InkPromptResolvers & {
			getRegistryCount: () => number;
			getRegistryList: () => Array<{
				homeRunId: string;
				label: string;
				startedAt: number;
			}>;
			waitAll: () => Promise<void>;
			dispatch: (line: string) => Promise<"exit" | "dispatched" | "handled">;
			getPanelStates: () => RunState[];
			cancel: (homeRunId: string, reason?: string) => Promise<unknown>;
			steer?: (homeRunId: string, instruction: string) => Promise<unknown>;
			shouldShowThinking?: (line: string) => boolean;
			thinkingLabelFor?: (line: string) => string | undefined;
		},
	) {
		this.#getRegistryCount = opts.getRegistryCount;
		this.#getRegistryList = opts.getRegistryList;
		this.#waitAll = opts.waitAll;
		this.#dispatch = opts.dispatch;
		this.#cancel = opts.cancel;
		this.#steer =
			opts.steer ??
			(async () => {
				throw new Error("Steering is unavailable");
			});
		this.#shouldShowThinking = opts.shouldShowThinking ?? (() => true);
		this.#thinkingLabelFor = opts.thinkingLabelFor ?? (() => undefined);
		this.#frame = new InkBridgeFrame(
			opts.getPanelStates,
			() => this.#prompts.state,
		);
		this.#prompts = new InkBridgePrompts(opts, {
			publish: () => this.#frame.publish(),
			commitLines: (speaker, lines) => this.commitLines(speaker, lines),
			resumeSession: (conversationId) =>
				this.dispatch(`/resume ${conversationId}`),
		});

		this.#ticker = setInterval(() => this.#frame.tick(), INK_TICK_MS);
		this.#ticker.unref?.();
	}

	startConversationPoller(poller: ConversationPoller): void {
		this.#poller = poller;
		for (const messageId of this.#pendingSeenMessageIds) {
			poller.markSeen(messageId);
		}
		this.#pendingSeenMessageIds.clear();
		for (const homeRunId of this.#pendingSeenRunIds) {
			poller.markRunSeen(homeRunId);
		}
		this.#pendingSeenRunIds.clear();
		poller.start();
	}

	markMessageSeen(messageId: string): void {
		if (this.#poller) {
			this.#poller.markSeen(messageId);
			return;
		}
		this.#pendingSeenMessageIds.add(messageId);
	}

	markRunSeen(homeRunId: string): void {
		if (this.#poller) {
			this.#poller.markRunSeen(homeRunId);
			return;
		}
		this.#pendingSeenRunIds.add(homeRunId);
	}

	setPollerConversation(conversationId: string): void {
		this.#poller?.setConversationId(conversationId);
	}

	/** Synchronously wipe to the banner before the caller commits more lines. */
	clearTranscript(lines: string[] = []): void {
		this.#frame.clearTranscript(lines);
	}

	/**
	 * Let Ink paint the cleared live state before the wipe. Otherwise useStdout
	 * restores the previous dynamic frame, including the stale spinner.
	 */
	async rebuildTranscript(lines: string[] = []): Promise<void> {
		this.#frame.resetThinking();
		this.#frame.publish();
		await new Promise<void>((resolve) => setTimeout(resolve, 0));
		this.clearTranscript(lines);
	}

	markDispatchInflight(): void {
		this.#poller?.setInflight();
		this.#frame.startThinking("awaiting_settlement");
	}

	clearDispatchInflight(): void {
		this.#poller?.clearInflight();
		this.#frame.finishThinking();
	}

	markActivity(): void {
		this.#frame.markActivity();
	}

	setConnection(status: ConnectionStatus): void {
		this.#frame.setConnection(status);
	}

	buildPrompt(): string {
		return "› ";
	}

	showSessionPicker(
		items: SessionPickerItem[],
		currentConversationId: string,
	): void {
		this.#prompts.showSessionPicker(items, currentConversationId);
	}

	dismissSessionPicker(): void {
		this.#prompts.dismissSessionPicker();
	}

	selectSession(conversationId: string): Promise<void> {
		return this.#prompts.selectSession(conversationId);
	}

	showApproval(prompt: Omit<ApprovalPromptState, "resolving">): void {
		this.#frame.resetThinking();
		this.#prompts.showApproval(prompt);
	}

	dismissApproval(): void {
		this.#prompts.dismissApproval();
	}

	respondApproval(
		decision: "approve" | "reject",
		rememberForSession: boolean,
	): Promise<void> {
		return this.#prompts.respondApproval(decision, rememberForSession);
	}

	showQuestion(prompt: Omit<QuestionPromptState, "resolving">): void {
		this.#frame.resetThinking();
		this.#prompts.showQuestion(prompt);
	}

	dismissQuestion(): void {
		this.#prompts.dismissQuestion();
	}

	respondQuestion(answer: string): Promise<void> {
		return this.#prompts.respondQuestion(answer);
	}

	setActivityMode(mode: ActivityDisplayMode): void {
		this.#frame.setActivityMode(mode);
	}

	cycleActivityMode(): void {
		this.#frame.cycleActivityMode();
	}

	async dispatch(
		line: string,
	): Promise<"exit" | "dispatched" | "handled" | string[]> {
		const showThinking = this.#shouldShowThinking(line);
		if (showThinking) {
			// Pause proactive polling until dispatch can register the run or seed
			// its message ID. Otherwise a fast answer could be rendered twice.
			this.#poller?.setInflight();
			this.#frame.startThinking(
				"contacting_home",
				this.#thinkingLabelFor(line),
			);
		}
		let result: "exit" | "dispatched" | "handled";
		try {
			result = await this.#dispatch(line);
		} catch (error) {
			if (showThinking) this.clearDispatchInflight();
			throw error;
		}
		// Only a registered background settler owns the spinner after dispatch.
		// Local commands and fast inline settlements must clear it here.
		if (
			showThinking &&
			(result !== "dispatched" || this.#getRegistryCount() === 0)
		) {
			this.clearDispatchInflight();
		}
		return result;
	}

	onUpdate(handler: (state: ReplState) => void): () => void {
		return this.#frame.onUpdate(handler);
	}

	shouldExit(): boolean {
		return this.#getRegistryCount() === 0;
	}

	foregroundRun(): { homeRunId: string; label: string } | null {
		const list = this.#getRegistryList();
		const foreground = list[list.length - 1];
		return foreground
			? { homeRunId: foreground.homeRunId, label: foreground.label }
			: null;
	}

	async steerForeground(instruction: string): Promise<boolean> {
		const foreground = this.foregroundRun();
		if (!foreground) return false;
		try {
			await this.#steer(foreground.homeRunId, instruction);
			this.commitLines("system", [
				`Steered ${foreground.label}. The active run will incorporate your follow-up.`,
			]);
			return true;
		} catch (error) {
			this.commitLines("error", [
				`Steering failed — ${error instanceof Error ? error.message : String(error)}. The message is still queued.`,
			]);
			return false;
		}
	}

	async waitAll(): Promise<void> {
		await this.#waitAll();
	}

	/** Cancel the newest run; its settlement is reported by the usual poller. */
	async interruptForeground(): Promise<void> {
		const list = this.#getRegistryList();
		const foreground = list[list.length - 1];
		if (!foreground) return;
		this.commitLines("system", [`Interrupting ${foreground.label}…`]);
		try {
			await this.#cancel(foreground.homeRunId, "canceled via Esc");
		} catch {
			// A failed cancel leaves settlement to the active run.
			this.#frame.appendTranscript("error", [
				`Couldn't interrupt run ${foreground.homeRunId}. To retry, use /cancel ${foreground.homeRunId}.`,
			]);
		}
	}

	commitLines(speaker: string, lines: string[]): void {
		this.#frame.commitLines(speaker, lines);
	}

	stop(): void {
		if (this.#ticker) {
			clearInterval(this.#ticker);
			this.#ticker = undefined;
		}
		this.#poller?.stop();
		this.#poller = undefined;
	}
}
