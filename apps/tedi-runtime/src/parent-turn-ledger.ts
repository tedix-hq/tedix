import type { ActiveTurnBinding } from "./runtime-state";
import type { TediRuntimeEvent } from "@tedix/api-contract/schemas/cognitive-runtime";
import { buildTediConversationId } from "@tedix/api-contract/utils/runtime-identity";
import { DEFAULT_SESSION_KEY } from "@tedix/tedi-session/session-harness";
import type { HttpPlatformClient } from "./brain/platform-client";
import type { RecentTurn } from "./bridge-turn-input";
import { type DurableCodePause } from "./durable-codemode-lifecycle";
import {
	type MirrorFailedTurnOpts,
	mirrorFailedTurnToLedger,
	mirrorTurnToLedger,
} from "./ledger-mirror";
import { ledgerMessageForRead, readLedgerConversation } from "./ledger-reader";
import { isEphemeralSession } from "./ledger-turn-identity";
import { LEDGER_OUTBOX_REDRIVE_SECONDS } from "./runtime-event-outbox-queue";
import {
	logTediRuntimeDiagnostic,
	logTediRuntimeFailure,
} from "./runtime-failure-log";
import { markStepCompleted } from "./runtime-latency-markers";
import {
	bodyExecutionUsageFromSteps,
	type FacetTurnUsage,
	type StepTelemetryPayload,
} from "./step-telemetry";
import type { RuntimeParentTurnsHost } from "./runtime-parent-turns";

export const parentTurnLedger = {
	/**
	 * Shared guard preamble for every per-turn ledger/telemetry write
	 * (`step.completed`, `message.progress`, `step.retry`, `context.injected`).
	 * Resolves the (tediId, runId, conversationId, platform) tuple the write
	 * binds to, or `null` when the write must be skipped:
	 *  - no tedi identity in DO state;
	 *  - no turn runId — never fabricate a Date.now()-derived one (an orphan
	 *    event under a runId no ledger turn shares is the corruption the
	 *    turn-binding refactor removed). `fallbackRunId` may stand in when the
	 *    caller carries its own (the retry path's workflow rounds);
	 *  - ephemeral (`__throwaway:`/`__test:`) conversations, which leave no
	 *    durable trace — checked on the RESOLVED conversationId, fallbacks
	 *    included;
	 *  - no platform client.
	 * `binding` overrides `this.activeTurnBinding` for turn families that
	 * thread an explicit {@link ActiveTurnBinding} instead of maintaining the
	 * instance field. `warnLabel` opts into one console.warn per skip reason
	 * (the step.completed path's observability; quieter paths omit it).
	 */
	async resolveTurnTelemetry(
		this: RuntimeParentTurnsHost,
		opts?: {
			binding?: ActiveTurnBinding | null;
			fallbackRunId?: string;
			fallbackConversationId?: string;
			warnLabel?: string;
		},
	): Promise<{
		tediId: string;
		runId: string;
		conversationId: string;
		platform: HttpPlatformClient;
	} | null> {
		const { tediId, slug } = this.state;
		const warn = (reason: string) => {
			if (opts?.warnLabel) {
				console.warn(`[${opts.warnLabel}] skipped: ${reason}`);
			}
		};
		if (!tediId) {
			warn("no tediId in state (state.tediId empty at telemetry record)");
			return null;
		}
		const active =
			opts && Object.hasOwn(opts, "binding")
				? opts.binding
				: this.activeTurnBinding;
		const runId = active?.runId ?? opts?.fallbackRunId;
		if (!runId) {
			warn(`no turn runId (tedi=${tediId})`);
			return null;
		}
		const conversationId =
			active?.conversationId ??
			opts?.fallbackConversationId ??
			`${slug || tediId}:agent:main:main`;
		if (this.isEphemeralConversation(conversationId)) return null;
		const platform = active?.platform ?? (await this.getPlatformClient());
		if (!platform) {
			warn(`no platform client (tedi=${tediId})`);
			return null;
		}
		return { tediId, runId, conversationId, platform };
	},
	/**
	 * Write one `step.completed` ledger event from an already-shaped payload.
	 * Called by native facet provider settlement on all turn paths (Tedix
	 * OS SSE `streamChatTurn` + WS chat). Best-effort: guards on identity +
	 * platform, never throws into a turn.
	 */
	async recordStepEvent(
		this: RuntimeParentTurnsHost,
		payload: StepTelemetryPayload,
		options?: {
			alreadyBuffered?: boolean;
			binding?: ActiveTurnBinding | null;
			fallbackRunId?: string;
			fallbackConversationId?: string;
		},
	): Promise<void> {
		try {
			const ctx = await this.resolveTurnTelemetry({
				...(options && Object.hasOwn(options, "binding")
					? { binding: options.binding }
					: {}),
				fallbackRunId: options?.fallbackRunId,
				fallbackConversationId: options?.fallbackConversationId,
				warnLabel: "isolate.step",
			});
			if (!ctx) return;
			const { tediId, runId, conversationId } = ctx;
			const sequence = this.stepEventSequence.next();
			// Buffer the step's tool/usage telemetry for this run so the post-turn
			// trace-bundle writer can emit tool-calls.jsonl (no diagnostics_channel).
			if (!options?.alreadyBuffered) {
				this.bufferToolStep(runId, {
					stepNumber: payload.stepNumber,
					finishReason: payload.finishReason,
					provider: payload.provider,
					model: payload.model,
					toolNames: payload.toolNames,
					toolCallCount: payload.toolCallCount,
					toolResultCount: payload.toolResultCount,
					usage: payload.usage as Record<string, number | null>,
				});
			}
			// Observational: durable locally, published to the ledger in the
			// background. `resolveTurnTelemetry` above still gates on a live
			// platform client, so a no-platform DO records nothing (unchanged).
			// `onLedgerMirror` drains the run before the terminal chain, so
			// run-completion visibility still implies step visibility.
			await this.eventOutbox.publish({
				id: `${runId}:step:${payload.stepNumber}:${sequence}`,
				tediId,
				kind: "step.completed",
				conversationId,
				runId,
				sequence,
				payload,
				runtime: { backend: "cloudflare-agents" },
				createdAt: new Date().toISOString(),
			});
			markStepCompleted({
				heapProxy: payload.heapProxy,
				tediId,
				runId,
				stepNumber: payload.stepNumber,
				finishReason: payload.finishReason,
				durationMs: payload.durationMs,
				inputTokens: payload.usage?.inputTokens ?? null,
				outputTokens: payload.usage?.outputTokens ?? null,
			});
			// Per-step signal lives entirely in the D1 ledger (`step.completed`
			// above) + the `_tr:"step"` console marker. The prior RUNTIME_ANALYTICS
			// `runtime_step` datapoint was write-only (zero readers) and fired on
			// every model step — the hottest write on the runtime hot path — so it
			// was removed. facet_turn + dangling_turn AE writes stay.
			if (this.env.ENVIRONMENT === "development") {
				console.log(
					`[isolate.step] recorded step.completed step=${payload.stepNumber} run=${runId} tools=${payload.toolCallCount}`,
				);
			}
		} catch (err) {
			// Telemetry is best-effort — never let a ledger write break a turn.
			logTediRuntimeFailure("tedi.runtime.step_telemetry_failed", err);
		}
	},
	/**
	 * Canonical per-model-round telemetry for a ConversationFacet. The facet
	 * owns Pi's task graph, so its real StepContext never reaches this parent's
	 * onStepFinish hook. Bind explicitly to the facet run instead of consulting
	 * activeTurnBinding, which may belong to another concurrent facet.
	 */
	async recordFacetModelStep(
		this: RuntimeParentTurnsHost,
		input: {
			payload: StepTelemetryPayload;
			runId: string;
			sessionKey: string;
		},
	): Promise<void> {
		if (!input.runId || !input.sessionKey) return;
		const { tediId, slug } = this.state;
		if (!tediId) return;
		await this.recordStepEvent(input.payload, {
			binding: null,
			fallbackRunId: input.runId,
			fallbackConversationId: buildTediConversationId({
				tediRef: slug || tediId,
				sessionKey: input.sessionKey,
			}),
		});
	},
	/**
	 * Ledger mirror callback.
	 *
	 * Emits the canonical 4-event sequence (message.received, run.started,
	 * message.completed, run.completed) to the cognitive-runtime ledger so
	 * Tedix OS, events_poll, and audit surfaces have a durable trail
	 * matching what container tedis produce. Single emitter (DO only); no
	 * edge mirror. Fail-soft — chat must never break on ledger write failures.
	 */
	async onLedgerMirror(
		this: RuntimeParentTurnsHost,
		payload: {
			sessionKey: string;
			user: RecentTurn;
			assistant: RecentTurn;
			/**
			 * Pre-built STABLE runId for this turn (`{tediId}:{surface}:{turnKey}`),
			 * derived by the entry point from the inbound client id. The 4-event chain
			 * and the trace bundle key off this exact id.
			 */
			runId: string;
			/** Cross-layer request trace propagated from the MCP gateway, when present. */
			traceId?: string;
			/** Surface tag — informational; the runId already encodes the surface. */
			origin?: string;
			/** Structured early-stop reason for partial facet turns. */
			stopReason?: string;
			/** Durable Code Mode paused this turn before applying its pending action. */
			durableCodePause?: DurableCodePause;
			/**
			 * Aggregate model-reported token usage for a FACET turn (MCP/mesh, durable
			 * workflow, Tedix OS SSE, email). Pi facets own provider settlement, so
			 * the parent cannot infer their usage — this carries the
			 * facet's own accumulation so `run.completed.tokensUsed` (the flywheel's
			 * `averageTokenCost` read) is not dark. Absent for parent-loop turns, whose
			 * usage still comes from the step buffer (`peekTotalTokens`).
			 */
			facetUsage?: FacetTurnUsage;
		},
	): Promise<void> {
		try {
			// Ephemeral (test/validation) sessions opt out of durable ledger
			// mirroring — see `isEphemeralSession`. The turn already ran + replied;
			// we just never record it, so harnesses don't pollute the ledger.
			if (isEphemeralSession(payload.sessionKey)) {
				if (this.runtimeAdmission())
					await this.completeRuntimeTurn(
						payload.runId,
						`${payload.runId}:ephemeral-answer`,
						{
							kind: "ephemeral_owned_answer",
							sessionKey: payload.sessionKey,
							assistant: payload.assistant,
						},
					);
				return;
			}
			await this.ensureIdentity();
			const { tediId, orgId, slug } = this.state;
			if (!tediId) {
				console.warn("[isolate-ledger-mirror] no tediId; skipping turn");
				return;
			}
			const platform = await this.getPlatformClient();
			if (!platform) {
				// T1.5: platform is null here, so NO durable `recordRuntimeEvent` is
				// possible (no transport). Emit a content-free console marker so
				// the dropped mirror is observable without session identifiers.
				// Mirror fail-soft is UNCHANGED — a dropped ledger write must never
				// fail the user turn. (The `runtime.mirror_skipped` ledger kind is
				// reserved for any future path that DOES have a platform client.)
				logTediRuntimeDiagnostic("tedi.runtime.turn_mirror_unavailable");
				return;
			}
			const conversationId = buildTediConversationId({
				tediRef: slug || tediId,
				sessionKey: payload.sessionKey,
			});
			const seen = this.state.ledgerConversationsSeen ?? [];
			const emitConversationCreated = !seen.includes(conversationId);

			// Peek at step telemetry BEFORE emitTraceBundleForRun drains it via
			// takePendingToolSteps — same totalTokens sum the scores.json accumulator
			// computes, lifted into run.completed so the durable ledger carries
			// turn-level token counts for the isolate body (parity with the kernel).
			const stepTotalTokens = this.peekTotalTokens(payload.runId);
			// Both terminal envelopes use the same real step usage and observed
			// identity. Mixed or missing model identities remain unknown.
			const usageSteps = this.peekPendingToolSteps(payload.runId);
			const usage =
				stepTotalTokens != null
					? bodyExecutionUsageFromSteps(usageSteps)
					: undefined;
			// Scalar tokensUsed for run.completed (the flywheel's `averageTokenCost`
			// read): prefer the FACET-reported turn total when present, else the
			// parent step-buffer total. Strict superset — a facet turn goes null →
			// its real total; a parent-loop turn (facetUsage absent) is byte-identical
			// to before. NULL-ABSENT preserved end to end: `facetUsage.totalTokens` is
			// itself null unless a facet step reported a finite total, so `?? step`
			// still yields null when neither source has data and `mirrorTurnToLedger`
			// omits the field (never a fabricated zero).
			const tokensUsed = payload.facetUsage?.totalTokens ?? stepTotalTokens;
			// Visibility barrier. Step/tool rows for this run publish in the
			// background (see `runtime-event-outbox.ts`); the kernel reconstructs a
			// delegated child's answer from its `tool.completed` rows as soon as it
			// sees `run.completed`, so drain the run before writing the lifecycle
			// chain. Off the answer's hot path — this mirror is queued (chat/MCP)
			// or runs inside the workflow commit, never between model rounds.
			await this.eventOutbox.flush(payload.runId);
			let terminalDropped = false;
			await mirrorTurnToLedger({
				platform: this.eventOutbox.orderedSink(platform),
				tediId,
				organizationId: orgId || undefined,
				conversationId,
				runId: payload.runId,
				traceId: payload.traceId,
				userTurn: {
					content: payload.user.content,
					...(payload.user.attachments?.length
						? { attachments: payload.user.attachments }
						: {}),
					ts: payload.user.ts,
				},
				assistantTurn: {
					content: payload.assistant.content,
					ts: payload.assistant.ts,
				},
				emitConversationCreated,
				tokensUsed,
				usage,
				stopReason: payload.stopReason,
				durableCodePause: payload.durableCodePause,
				onTerminalDrop: async (event) => {
					terminalDropped = true;
					await this.enqueueLedgerOutbox(event);
				},
			});

			const admission = this.runtimeAdmission();
			if (admission) {
				await admission.assertOriginalClaim({
					runId: payload.runId,
					sessionKey: payload.sessionKey,
				});
				const outbox = await this.eventOutbox.inspectRun(payload.runId);
				if (
					terminalDropped ||
					outbox.observational ||
					outbox.terminal ||
					outbox.blockedPending ||
					outbox.blockedInMemory ||
					outbox.inFlight
				)
					throw new Error("Original run ledger delivery is unsettled");
				const receipt = {
					sessionKey: payload.sessionKey,
					assistant: payload.assistant,
					stopReason: payload.stopReason ?? null,
				};
				await this.ctx.storage.put(
					`runtime-admission-settlement:${payload.runId}`,
					receipt,
				);
				const row = this.ctx.storage.sql
					.exec<{ input: string }>(
						"SELECT input FROM runtime_admission_identities WHERE run_id=?",
						payload.runId,
					)
					.toArray()[0];
				if (!row) throw new Error("Missing original run admission input");
				if (JSON.parse(row.input).kind !== "telegram")
					await this.completeRuntimeTurn(
						payload.runId,
						`${payload.runId}:ledger`,
						receipt,
					);
			}

			if (emitConversationCreated) {
				this.setState({
					...this.state,
					ledgerConversationsSeen: [...seen, conversationId].slice(-200),
				});
			}

			// Harness-version + trace-bundle emission (body version, harness
			// version, certification status, and trace bundle IDs per run). Runs in this queued, retried, off-hot-path context after the
			// 4-event chain is written. Best-effort: a harness write must never
			// invalidate the ledger mirror it follows.
			await this.emitTraceBundleForRun({
				platform,
				tediId,
				orgId: orgId || undefined,
				conversationId,
				sessionKey: payload.sessionKey || DEFAULT_SESSION_KEY,
				runId: payload.runId,
				startedAt: new Date(payload.user.ts).toISOString(),
				endedAt: new Date(payload.assistant.ts).toISOString(),
				emitConversationCreated,
			});
		} catch (err) {
			logTediRuntimeFailure("tedi.runtime.turn_mirror_failed", err, "error");
			if (this.runtimeAdmission()) throw err;
			// Fail-soft — never break chat.
		}
	},
	/**
	 * Mirror a FAILED turn into the ledger (message.received + run.started +
	 * run.failed) so a turn that aborted (LLM error, empty assistant message)
	 * is visible in `tedi_runtime_events` instead of emitting nothing. Shares
	 * the success path's conversationId + (tediId, origin, userTs) runId shape
	 * so the failed run correlates with any tool.* events emitted before the
	 * abort. Fail-soft — the ledger emission must never throw and break the
	 * response.
	 */
	async mirrorFailedTurn(
		this: RuntimeParentTurnsHost,
		input: {
			sessionKey: string;
			/** Pre-built stable runId (`{tediId}:{surface}:{turnKey}`) for this turn. */
			runId: string;
			/** Cross-layer request trace propagated from the MCP gateway, when present. */
			traceId?: string;
			user: RecentTurn;
			assistant?: RecentTurn;
			error: string;
			/** Recovery-exhaustion context, attached to the `run.failed` payload. */
			recovery?: MirrorFailedTurnOpts["recovery"];
		},
	): Promise<void> {
		try {
			// Ephemeral (test/validation) sessions are never durably recorded —
			// not even their failures (see `isEphemeralSession`).
			if (isEphemeralSession(input.sessionKey)) return;
			await this.ensureIdentity();
			const { tediId, orgId, slug } = this.state;
			if (!tediId) return;
			const platform = await this.getPlatformClient();
			if (!platform) {
				logTediRuntimeDiagnostic(
					"tedi.runtime.failed_turn_mirror_unavailable",
					"error",
				);
				return;
			}
			const conversationId = buildTediConversationId({
				tediRef: slug || tediId,
				sessionKey: input.sessionKey,
			});
			const seen = this.state.ledgerConversationsSeen ?? [];
			const emitConversationCreated = !seen.includes(conversationId);

			// Visibility barrier. Step/tool rows for this run publish in the
			// background (see `runtime-event-outbox.ts`); the kernel reconstructs a
			// delegated child's answer from its `tool.completed` rows as soon as it
			// sees `run.completed`, so drain the run before writing the lifecycle
			// chain. Off the answer's hot path — this mirror is queued (chat/MCP)
			// or runs inside the workflow commit, never between model rounds.
			await this.eventOutbox.flush(input.runId);
			await mirrorFailedTurnToLedger({
				platform: this.eventOutbox.orderedSink(platform),
				tediId,
				organizationId: orgId || undefined,
				conversationId,
				runId: input.runId,
				traceId: input.traceId,
				userTurn: {
					content: input.user.content,
					...(input.user.attachments?.length
						? { attachments: input.user.attachments }
						: {}),
					ts: input.user.ts,
				},
				assistantTurn: input.assistant
					? { content: input.assistant.content, ts: input.assistant.ts }
					: undefined,
				error: input.error,
				recovery: input.recovery,
				emitConversationCreated,
				onTerminalDrop: (event) => this.enqueueLedgerOutbox(event),
			});

			if (emitConversationCreated) {
				this.setState({
					...this.state,
					ledgerConversationsSeen: [...seen, conversationId].slice(-200),
				});
			}
		} catch (err) {
			logTediRuntimeFailure(
				"tedi.runtime.failed_turn_ledger_write_failed",
				err,
				"error",
			);
			// Fail-soft — never break the response.
		}
	},
	/**
	 * Last-resort durable lane for TERMINAL ledger events
	 * (run.completed/failed/canceled) that exhausted the mirror's in-process
	 * retries. Settlement reads the ledger, so a dropped terminal event silently
	 * orphans the run. Mechanism lives in `runtime-event-outbox.ts`.
	 */
	async enqueueLedgerOutbox(
		this: RuntimeParentTurnsHost,
		event: TediRuntimeEvent,
	): Promise<void> {
		await this.eventOutbox.enqueueTerminal(event);
	},
	/** Scheduled redrive of the ledger outbox; reschedules while non-empty. */
	async redriveLedgerOutbox(this: RuntimeParentTurnsHost): Promise<void> {
		if (await this.eventOutbox.redrive()) {
			// An idempotent schedule would reuse the running job, which is about to be deleted.
			await this.schedule(
				LEDGER_OUTBOX_REDRIVE_SECONDS,
				"redriveLedgerOutbox",
				{},
				{ idempotent: false, retry: { maxAttempts: 3 } },
			);
		}
	},
	messagesForSession(this: RuntimeParentTurnsHost, sessionKey: string) {
		return this.sessionRepo
			.listTurns()
			.filter((turn) => (turn.sessionKey || DEFAULT_SESSION_KEY) === sessionKey)
			.map((turn) => ({
				role: turn.role,
				content: turn.content,
				text: turn.content,
				ts: turn.ts,
				timestamp: turn.ts,
			}));
	},
	/**
	 * Tedix-owned per-conversation model-context builder — the read half of the
	 * isolate session-harness contract;
	 * see docs/engineering/tedi/agent-runtime.md). Returns the `{role,content}`
	 * history for ONE conversation, **filtered by `sessionKey`** so the model
	 * never sees turns from a different conversation.
	 *
	 * LEDGER-FIRST: the harness reconstructs prior history from the canonical D1
	 * ledger (`tedi_runtime_events`) and merges the in-flight tail from the
	 * append-only session repo's bounded hot projection — so a fresh/rebound DO
	 * (body swap, eviction, cold start) still gets full per-conversation context,
	 * not just the cache.
	 * Every turn path MUST build context through `this.sessionHarness` — a raw
	 * session-repo read leaks cross-session context into the prompt and loses
	 * durable history on a cold body. (The `buildSessionContext` thin alias was
	 * deleted with its last caller.)
	 */
	/**
	 * Shared message-read logic for both the `messages_read` MCP tool and the
	 * `/__internal/messages/read` service-binding route used by the Tedix OS's SSR
	 * transcript loader. Ledger first (durable, cross-runtime visible); DO state
	 * fallback covers in-session continuity before the +1s mirror lands AND
	 * environments where the ledger read fails.
	 */
	async readMessagesForSession(
		this: RuntimeParentTurnsHost,
		sessionKey: string,
		limit?: number,
	) {
		const conversationId = buildTediConversationId({
			tediRef: this.state.slug || this.state.tediId,
			sessionKey,
		});
		const tediId = this.state.tediId;
		const localMessages = this.messagesForSession(sessionKey).slice(
			-(limit ?? 50),
		);
		const ledgerRead = tediId
			? await readLedgerConversation({
					env: this.env,
					tediId,
					conversationId,
					limit: limit ?? 50,
				})
			: null;
		const ledger = ledgerRead?.messages ?? null;
		if (ledger && ledger.length > 0 && ledger.length >= localMessages.length) {
			return {
				session_key: sessionKey,
				messages: ledger.map(ledgerMessageForRead),
			};
		}
		return {
			session_key: sessionKey,
			messages: localMessages,
		};
	},
	async readConversationForSession(
		this: RuntimeParentTurnsHost,
		sessionKey: string,
	) {
		const result = await this.readMessagesForSession(sessionKey);
		return {
			session_key: sessionKey,
			title: this.state.slug || this.name || "main",
			messageCount: result.messages.length,
			messages: result.messages,
		};
	},
	async readConversationSummaryForSession(
		this: RuntimeParentTurnsHost,
		sessionKey: string,
	) {
		const conversation = await this.readConversationForSession(sessionKey);
		const last = conversation.messages[conversation.messages.length - 1];
		return {
			session_key: conversation.session_key,
			title: conversation.title,
			messageCount: conversation.messageCount,
			updatedAt: last?.ts ?? null,
		};
	},
};
