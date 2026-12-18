import { buildTediConversationId } from "@tedix/api-contract/utils/runtime-identity";
import {
	branchFingerprint,
	type SessionBranchFingerprint,
	type SessionEntry,
} from "@tedix/tedi-session/session-branch";
import {
	type CompactionResult,
	DEFAULT_KEEP_RECENT_TOKENS,
} from "@tedix/tedi-session/session-repo";
import { resolveMaxAiRequestBytes } from "./ai-request-guard";
import { buildCompactionLedgerPayload } from "./compaction-ledger";
import { sanitizeTurnKey } from "./ledger-turn-identity";
import { ObserverProviderResponseError } from "./llm";
import { observerCompletion } from "./observer-llm";
import { summarizeContextEntries } from "./pi-compaction";
import { logTediRuntimeFailure } from "./runtime-failure-log";
import type { RuntimeMemoryHost } from "./runtime-memory";

/**
 * The journal cannot prove that a running pass is safe to settle.
 * Retrying immediately cannot resolve the uncertainty.
 */
export class CompactionReconciliationError extends Error {
	override name = "CompactionReconciliationError";
}

/**
 * Per-session compaction callback (queued, retried). Runs AFTER the assistant
 * turn is committed so the just-appended turns are part of the window. The DO
 * has no `waitUntil`, so compaction goes through the same durable
 * `this.queue(...)` substrate as `onBridgeTurn` / `onLedgerMirror` rather than
 * a bare fire-and-forget that a hibernating DO could drop.
 *
 * `compactSession` itself is a FAST NO-OP unless the session exceeds the
 * keep-recent-token budget (it walks the branch and returns early when the
 * head fits), so it is safe to enqueue every turn. The summarizer port is
 * best-effort: a `null`/throw makes the repo append no marker and never throws
 * into the queue. Non-destructive — the marker is an append-only read-time
 * overlay; the original `session_entries` rows stay on disk.
 */
export async function onCompactSession(
	this: RuntimeMemoryHost,
	payload: {
		sessionKey: string;
		operationId: string;
	},
): Promise<void> {
	if (typeof payload.operationId !== "string")
		throw new Error("Compaction callback lacks accepted operation");
	try {
		await this.runCompaction(
			payload.sessionKey,
			undefined,
			payload.operationId,
		);
	} catch (error) {
		// Report it once; a queue retry would throw the same error again.
		if (!(error instanceof CompactionReconciliationError)) throw error;
		logTediRuntimeFailure(
			"tedi.runtime.compaction_reconciliation_required",
			error,
		);
	}
}

export async function prepareCompaction(
	this: RuntimeMemoryHost,
	sessionKey: string,
	opts?: { keepRecentTokens?: number },
) {
	await this.ensureIdentity();
	// The input freezes the observer model; resolve the tedi's policy first so a
	// cold object does not freeze the unloaded-policy default instead.
	await this.ensureModelPolicy().catch(() => {});
	const modelRef = this.modelOverrideForSurface("observer")?.modelRef ?? null;
	const input = {
		kind: "session-compaction",
		sessionKey,
		options: {
			keepRecentTokens: opts?.keepRecentTokens ?? DEFAULT_KEEP_RECENT_TOKENS,
			modelRef,
			deployment: modelRef?.startsWith("azure-openai/")
				? (this.observerDeploymentForTurn() ?? null)
				: null,
		},
		// The raw branch is the whole session history; journal its identity only.
		source: this.sessionRepo.getBranchFingerprint(sessionKey),
	};
	const operationId = `${this.state.tediId}:compaction:${await this.runtimeReceiptHash(input)}`;
	await this.acceptRuntimeTurn(operationId, sessionKey, input);
	const key = `runtime-compaction:${operationId}`;
	return this.ctx.storage.transactionSync(() => {
		const previous = this.ctx.storage.kv.get<{
			input: typeof input;
			stage: "accepted" | "running" | "completed";
			result?: CompactionResult | null;
			modelReceipt?: unknown;
		}>(key);
		if (previous && JSON.stringify(previous.input) !== JSON.stringify(input))
			throw new Error("Compaction immutable input changed");
		if (!previous) this.ctx.storage.kv.put(key, { input, stage: "accepted" });
		return operationId;
	});
}

/**
 * Run one compaction pass AND make it OBSERVABLE — the shared seam behind both
 * the queued {@link onCompactSession} (per-turn, default budget) and the admin
 * FORCE hook (`/__admin/force-compact`, tiny budget). Delegates the cut to
 * `sessionRepo.compactSession` (non-destructive read-time overlay), then, ONLY
 * when a marker was actually appended, emits ONE canonical `context.compacted`
 * runtime event into D1 `tedi_runtime_events` so the compaction is queryable in
 * the ledger.
 *
 * The event id embeds `runId` + `firstKeptEntryId` so a retried compaction at
 * the same cut is idempotent (matches the `session_entries` marker PK, which is
 * also keyed on `firstKeptEntryId`). `conversationId` uses the same
 * `${slug||tediId}:${sessionKey}` shape as every other isolate ledger emitter.
 * Best-effort throughout: the cut itself never throws into a turn, and the
 * event emission is wrapped so a ledger hiccup never undoes a successful cut.
 *
 * Returns the {@link CompactionResult} (or null) so the FORCE route can echo it
 * back to the operator as proof.
 */
export type CompactionSummaryObserver = {
	onDispatchReady?: () => void;
	/** The summarizer returns null on any failure; this names the cause. */
	onFailure?: (error: unknown) => void;
	/** The provider answered, so its result is known even when unusable. */
	onReturned?: () => void;
};

export async function summarizeAdmittedCompaction(
	this: RuntimeMemoryHost,
	entries: Parameters<typeof summarizeContextEntries>[1],
	previousSummary: string | undefined,
	sessionKey: string,
	options: { modelRef: string | null; deployment: string | null },
	operationId: string,
	observer?: CompactionSummaryObserver,
) {
	return summarizeContextEntries(
		this.env,
		entries,
		previousSummary,
		this.tediAigMetadata("observer:session-compaction", { sessionKey }),
		{
			modelRef: options.modelRef ?? undefined,
			deployment: options.deployment ?? undefined,
			// Paid inference refuses a call without the accepted operation's origin.
			beforeDispatch: this.observerBeforeDispatch(
				operationId,
				operationId,
				observer?.onDispatchReady,
			),
		},
		async (call) => {
			try {
				const text = await observerCompletion(call);
				observer?.onReturned?.();
				return text;
			} catch (error) {
				observer?.onFailure?.(error);
				throw error;
			}
		},
	);
}

export async function runCompaction(
	this: RuntimeMemoryHost,
	sessionKey: string,
	opts?: { keepRecentTokens?: number },
	acceptedOperationId?: string,
): Promise<CompactionResult | null> {
	const operationId =
		acceptedOperationId ?? (await this.prepareCompaction(sessionKey, opts));
	const key = `runtime-compaction:${operationId}`;
	type Journal = {
		input: {
			kind: string;
			sessionKey: string;
			options: {
				keepRecentTokens: number;
				modelRef: string | null;
				deployment: string | null;
			};
			/** Journals written before the fingerprint hold the full branch. */
			source: SessionBranchFingerprint | SessionEntry[];
		};
		stage: "accepted" | "running" | "completed";
		result?: CompactionResult | null;
		modelReceipt?: unknown;
	};
	const original = this.ctx.storage.kv.get<Journal>(key);
	if (
		!original ||
		original.input.sessionKey !== sessionKey ||
		original.input.kind !== "session-compaction"
	)
		throw new Error("Missing original compaction operation");
	const expectedSource = Array.isArray(original.input.source)
		? branchFingerprint(original.input.source)
		: original.input.source;
	const sourceChanged = () =>
		JSON.stringify(this.sessionRepo.getBranchFingerprint(sessionKey)) !==
		JSON.stringify(expectedSource);
	const admission = this.runtimeAdmission();
	const accepted = await admission?.assertOriginalClaim({
		runId: operationId,
		sessionKey,
		input: original.input,
	});
	const originalInput = JSON.stringify(original.input);
	const readJournal = () => {
		const current = this.ctx.storage.kv.get<Journal>(key);
		if (!current || JSON.stringify(current.input) !== originalInput)
			throw new Error("Compaction journal changed");
		return current;
	};
	const finish = async () => {
		const receipt = readJournal();
		if (receipt.stage !== "completed")
			throw new Error("Compaction terminal receipt missing");
		const result = receipt.result ?? null;
		await this.completeRuntimeTurn(operationId, operationId, {
			inputHash: await this.runtimeReceiptHash(original.input),
			result,
			modelReceipt: receipt.modelReceipt ?? null,
		});
		return result;
	};
	const shouldDispatch = this.ctx.storage.transactionSync(() => {
		const current = readJournal();
		if (current.stage === "completed") return false;
		admission?.assertAcceptedTurnSync({
			runId: operationId,
			expected: accepted,
		});
		if (current.stage === "running") {
			// A compaction marker requires a model receipt. When the source has
			// moved and there is no receipt, this pass has no marker to preserve
			// and can no longer write one.
			if (current.modelReceipt === undefined && sourceChanged()) {
				this.ctx.storage.kv.put(key, {
					...current,
					stage: "completed",
					result: null,
				});
				return false;
			}
			throw new CompactionReconciliationError(
				"Compaction already dispatched; reconciliation required",
			);
		}
		if (current.stage !== "accepted")
			throw new Error("Compaction journal changed");
		// Turns that arrived after the source only extend it; the pass still
		// summarizes complete history. Requiring an identical branch meant a
		// busy session never compacted and re-ran the model after every turn.
		// A rewritten branch can never extend the source again, so a retry
		// cannot succeed: settle the pass as an expected skip.
		if (!this.sessionRepo.branchExtends(sessionKey, expectedSource)) {
			this.ctx.storage.kv.put(key, {
				...current,
				stage: "completed",
				result: null,
			});
			return false;
		}
		this.ctx.storage.kv.put(key, { ...current, stage: "running" });
		return true;
	});
	if (!shouldDispatch) return finish();
	let modelCalled = false;
	let dispatchReady = false;
	// The provider answered, so nothing about its result is unknown: the pass
	// has no summary to commit (empty reply, or the branch moved on). It is
	// settled as not compacted instead of failing every retry.
	let providerReturned = false;
	let knownNoCommit = false;
	let branchMoved = false;
	let summarizerFailure: unknown;
	let compactionFailure: unknown;
	const result = await this.sessionRepo.compactSession(
		sessionKey,
		async (entries, previousSummary) => {
			// compactSession read the branch in this same synchronous step.
			const seen = this.sessionRepo.sessionHead(sessionKey);
			const seenChanged = () =>
				!this.sessionRepo.branchExtends(sessionKey, seen);
			await admission?.assertAcceptedTurn({
				runId: operationId,
				sessionKey,
				input: original.input,
			});
			if (seenChanged())
				throw new Error("Compaction source branch changed before model");
			if (!entries.some((entry) => entry.content.trim())) return null;
			modelCalled = true;
			const summary = await this.summarizeAdmittedCompaction(
				entries,
				previousSummary,
				sessionKey,
				original.input.options,
				operationId,
				{
					onDispatchReady: () => {
						dispatchReady = true;
					},
					onFailure: (error) => {
						summarizerFailure = error;
					},
					onReturned: () => {
						providerReturned = true;
					},
				},
			).catch((error: unknown) => {
				summarizerFailure = error;
				return null;
			});
			if (!summary?.trim()) {
				summarizerFailure ??= new Error("Compaction summary empty");
				// An error status is an answer too: no completion exists to commit.
				knownNoCommit =
					providerReturned ||
					summarizerFailure instanceof ObserverProviderResponseError;
				throw new Error(
					"Compaction model result unknown; reconciliation required",
				);
			}
			dispatchReady = true;
			const modelReceipt = {
				summaryHash: await this.runtimeReceiptHash(summary),
				entriesHash: await this.runtimeReceiptHash({
					entries,
					previousSummary: previousSummary ?? null,
				}),
			};
			// A retry may have settled this pass while the hashes were pending.
			const current = readJournal();
			if (current.stage === "completed") return null;
			if (current.stage !== "running")
				throw new Error("Compaction dispatched journal changed");
			this.ctx.storage.kv.put(key, { ...current, modelReceipt });
			await admission?.assertAcceptedTurn({
				runId: operationId,
				sessionKey,
				input: original.input,
			});
			if (seenChanged()) {
				knownNoCommit = true;
				branchMoved = true;
				throw new Error("Compaction source branch changed before commit");
			}
			return summary;
		},
		{
			onError: (error) => {
				compactionFailure = error;
			},
			keepRecentTokens: original.input.options.keepRecentTokens,
			// Leave room for the system prompt, summary wrappers and provider JSON.
			// The transport still checks the exact serialized body before dispatch.
			maxSummaryInputBytes:
				resolveMaxAiRequestBytes(this.env.TEDI_MAX_AI_REQUEST_BYTES) - 8192,
		},
	);
	if (readJournal().stage === "completed") return finish();
	// A summarizer that failed before its dispatch guard first passed never
	// reserved billing or reached a provider, so the pass is a plain skip.
	// Leaving it running would fail every retry as already dispatched.
	// Billing admission refuses before any provider send, so it is a skip too.
	const refusedBeforeSend =
		!providerReturned &&
		(summarizerFailure as Error | undefined)?.name === "BillingAdmissionError";
	if (
		modelCalled &&
		(!dispatchReady || refusedBeforeSend) &&
		!result?.compacted
	) {
		logTediRuntimeFailure("tedi.runtime.compaction_failed", summarizerFailure);
		modelCalled = false;
	}
	if (modelCalled && !result?.compacted) {
		// A branch that moved on while the provider answered is an expected skip.
		if (!branchMoved)
			logTediRuntimeFailure(
				"tedi.runtime.compaction_failed",
				summarizerFailure ?? compactionFailure,
			);
		if (!knownNoCommit)
			throw new Error(
				"Compaction dispatched without verified commit; reconciliation required",
			);
	}
	const settle = async () => {
		const current = readJournal();
		if (current.stage !== "running")
			throw new Error("Compaction dispatched journal changed");
		this.ctx.storage.kv.put(key, { ...current, stage: "completed", result });
		return finish();
	};
	if (!result?.compacted) return settle();

	// Observability: emit ONE canonical ledger event for the real cut.
	try {
		await this.ensureIdentity();
		const { tediId, slug } = this.state;
		if (!tediId) throw new Error("Compaction owner missing");
		const platform = await this.getPlatformClient();
		if (!platform) throw new Error("Compaction ledger port missing");
		const conversationId = buildTediConversationId({
			tediRef: slug || tediId,
			sessionKey,
		});
		// Compaction is a SESSION event, not a turn, so it gets its own
		// deterministic non-turn id keyed on the compaction marker (always
		// present after a real cut — `if (!result?.compacted) return` above
		// guarantees it). Deliberately NOT a `{surface}` runId, so it never
		// collides with turn runIds or their `{runId}:{seq}` event ids.
		const runId = `${tediId}:compaction:${sanitizeTurnKey(String(result.markerTs))}`;
		const payload = buildCompactionLedgerPayload(sessionKey, result);
		await admission?.assertAcceptedTurn({
			runId: operationId,
			sessionKey,
			input: original.input,
		});
		await platform.recordRuntimeEvent({
			id: `${runId}:compaction:${payload.firstKeptEntryId}`,
			tediId,
			kind: "context.compacted",
			conversationId,
			runId,
			sequence: 0,
			payload,
			runtime: { backend: "cloudflare-agents" },
			createdAt: new Date().toISOString(),
		});
	} catch (err) {
		// Ledger emission is best-effort — the cut already succeeded.
		logTediRuntimeFailure("tedi.runtime.compaction_ledger_emit_failed", err);
	}
	return settle();
}

/**
 * Enqueue a best-effort per-session compaction pass through the durable queue.
 * Called from every SUCCESS turn fan-out (right after the daily-log enqueue).
 * `compactSession` no-ops cheaply when under budget, so this is safe per turn.
 */
export async function enqueueCompaction(
	this: RuntimeMemoryHost,
	sessionKey: string,
): Promise<void> {
	const operationId = await this.prepareCompaction(sessionKey);
	await this.queue(
		"onCompactSession",
		{ sessionKey, operationId },
		{ retry: { maxAttempts: 2 } },
	);
}
