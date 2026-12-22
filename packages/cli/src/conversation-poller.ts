import {
	type ConversationPollerOptions,
	type PollerState,
	processPollPage,
} from "./conversation-poll-page";

/**
 * Polls for new assistant messages while the REPL is active. Message and run
 * IDs from the dispatch path prevent answers from appearing twice.
 */
export class ConversationPoller {
	readonly #opts: Required<
		Omit<ConversationPollerOptions, "onError" | "sinceTs">
	> &
		Pick<ConversationPollerOptions, "onError">;

	readonly #state: PollerState = {
		seen: new Set<string>(),
		seenRunIds: new Set<string>(),
		inflightCount: 0,
	};

	#timer: ReturnType<typeof setTimeout> | undefined;
	#stopped = false;
	#polling = false;

	constructor(opts: ConversationPollerOptions) {
		this.#opts = {
			onNewAssistantMessage: opts.onNewAssistantMessage,
			onError: opts.onError,
			intervalMs: opts.intervalMs ?? 4_000,
			inflightGraceMs: opts.inflightGraceMs ?? 120_000,
			conversationId: opts.conversationId,
			readMessages: opts.readMessages,
		};
		// Never surface conversation history that predates this REPL session.
		this.#state.sinceTs = opts.sinceTs ?? Date.now();
	}

	/**
	 * Retarget the poller to another conversation (session switch in the REPL).
	 * Resets the since-gate to "now" so the switched-to conversation's history
	 * doesn't burst into the transcript; the SEEN sets are keyed by globally
	 * unique message ids, so they carry over safely.
	 */
	setConversationId(conversationId: string): void {
		this.#opts.conversationId = conversationId;
		this.#state.sinceTs = Date.now();
	}

	/** The conversation currently being polled. */
	get conversationId(): string {
		return this.#opts.conversationId;
	}

	/**
	 * Seed a known message id into SEEN without triggering a callback.
	 * Call this for every message committed by the dispatch path so the poller
	 * never double-shows it.
	 */
	markSeen(id: string): void {
		this.#state.seen.add(id);
	}

	/**
	 * Seed a home run id whose output message was already committed by the
	 * dispatch path. The poller skips any assistant message whose `runId` matches,
	 * preventing the dispatch-settled answer from appearing twice in the transcript.
	 *
	 * Call from backgroundSettleInk immediately before bridge.commitLines.
	 */
	markRunSeen(homeRunId: string): void {
		this.#state.seenRunIds.add(homeRunId);
	}

	/**
	 * Mark a run as in-flight. The poller skips polls only within the
	 * `inflightGraceMs` window; past it, polling resumes even while in-flight so
	 * a server-settled turn the settle path lost track of still surfaces.
	 * Call `clearInflight` when the dispatch settles.
	 */
	setInflight(): void {
		if (this.#state.inflightCount === 0) {
			this.#state.inflightSince = Date.now();
		}
		this.#state.inflightCount++;
	}

	/** Mark one in-flight dispatch as settled. */
	clearInflight(): void {
		if (this.#state.inflightCount > 0) this.#state.inflightCount--;
		if (this.#state.inflightCount === 0) {
			this.#state.inflightSince = undefined;
		}
	}

	/** True when at least one dispatch is in-flight. */
	get isInflight(): boolean {
		return this.#state.inflightCount > 0;
	}

	/** Start polling. Safe to call once. */
	start(): void {
		if (this.#stopped) return;
		this.#scheduleNext();
	}

	/** Stop polling permanently (called on REPL exit). */
	stop(): void {
		this.#stopped = true;
		if (this.#timer !== undefined) {
			clearTimeout(this.#timer);
			this.#timer = undefined;
		}
	}

	// ── Internal ─────────────────────────────────────────────────────────────

	#scheduleNext(): void {
		if (this.#stopped) return;
		this.#timer = setTimeout(() => {
			void this.#doPoll();
		}, this.#opts.intervalMs);
		this.#timer.unref?.();
	}

	async #doPoll(): Promise<void> {
		if (this.#stopped) return;
		// Skip while a dispatch is in-flight (reduces load) — but only within the
		// grace window. Past it, keep polling even while in-flight: a turn that
		// settled server-side while the CLI's settle path stayed blind must still
		// surface its answer (dedup via SEEN/run-id sets covers the race with the
		// settle path).
		if (this.#state.inflightCount > 0) {
			const since = this.#state.inflightSince ?? 0;
			if (Date.now() - since < this.#opts.inflightGraceMs) {
				this.#scheduleNext();
				return;
			}
		}
		if (this.#polling) {
			// Prevent concurrent polls from a slow network call.
			this.#scheduleNext();
			return;
		}
		this.#polling = true;
		try {
			const payload = await this.#opts.readMessages(this.#opts.conversationId);
			if (this.#stopped) return;
			const surfaced = processPollPage(payload, this.#state);
			for (const msg of surfaced) {
				try {
					this.#opts.onNewAssistantMessage(msg);
				} catch {
					// Callback error must not stop the poller.
				}
			}
		} catch (error) {
			// Fail-soft: poll errors never crash or affect the transcript.
			try {
				this.#opts.onError?.(error);
			} catch {
				// ignore callback errors
			}
		} finally {
			this.#polling = false;
			this.#scheduleNext();
		}
	}
}
