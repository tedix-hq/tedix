import type { UIMessage } from "ai";
import {
	INTERRUPTED_EFFECTS,
	isReplaySafeRecoveryTool,
	reconcileToolEffects,
	terminalToolCallIds,
	type ReconcileEffect,
	type ReconciledToolEffect,
} from "./pi-effect-reconciliation";
import {
	applyPiProviderReceipt,
	PiAccountingError,
	preparePiReservation,
	RECEIPT_CONFLICT,
	validatePiReservation,
	type PiAccountingAttempt,
	type PiAccountingPolicy,
	type PiInferenceEstimate,
	type PiPreparedProviderAttempt,
	type PiProviderAttempt,
	type PiStepReceipt,
	type PiStepReservation,
} from "./pi-provider-accounting";
import { emptyFacetTurnUsage, type FacetTurnUsage } from "./step-telemetry";

export interface PiAccountingAuthority {
	reconcileEffect?: ReconcileEffect;
	assertActive(runId: string): Promise<void>;
	reserveStep(input: PiStepReservation): Promise<unknown>;
	recordStep(input: PiStepReceipt): Promise<unknown>;
}

export interface PiAccountingCheckpoint {
	version: 1;
	runId: string;
	attempts: PiAccountingAttempt[];
	fault: string | null;
	receiptFault?: boolean;
	recoveredEffects?: ReconciledToolEffect[];
}

type JournalStorage = Pick<DurableObjectStorage, "get" | "put">;

/** Run-scoped accounting outbox. Persist reservations before native provider
 * dispatch and usage before parent acknowledgement. Faults survive instance resets.
 */
export class PiTurnAccounting {
	private fault: Error | null = null;
	private activeAttempt: string | null = null;
	private readonly liveProviderAttempts = new Set<string>();
	private runId: string | null = null;
	private toolFence: Promise<void> = Promise.resolve();
	private receiptFence: Promise<void> = Promise.resolve();

	constructor(
		private readonly storage: JournalStorage,
		private readonly authority: PiAccountingAuthority,
	) {}

	hasFault(): boolean {
		return this.fault !== null;
	}

	private key(runId: string): string {
		return `pi-accounting:${runId}`;
	}

	async inspect(runId: string): Promise<PiAccountingCheckpoint> {
		if (await this.storage.get(`think-accounting:${runId}`))
			throw new PiAccountingError(
				"Original accounting requires explicit state cutover",
			);
		const stored = await this.storage.get<PiAccountingCheckpoint>(
			this.key(runId),
		);
		if (
			stored &&
			(stored.version !== 1 ||
				stored.runId !== runId ||
				!Array.isArray(stored.attempts) ||
				(stored.fault !== null && typeof stored.fault !== "string") ||
				(stored.receiptFault !== undefined &&
					typeof stored.receiptFault !== "boolean") ||
				stored.attempts.some(
					(attempt) =>
						!attempt ||
						typeof attempt.id !== "string" ||
						!attempt.id ||
						!Number.isSafeInteger(attempt.estimatedTokens) ||
						attempt.estimatedTokens <= 0 ||
						!["prepared", "started", "completed", "unknown"].includes(
							attempt.phase,
						) ||
						typeof attempt.acknowledged !== "boolean" ||
						typeof attempt.effectsStarted !== "boolean" ||
						(attempt.interruptedReceiptSealed !== undefined &&
							(attempt.interruptedReceiptSealed !== true ||
								attempt.phase !== "unknown")) ||
						(attempt.effectsSealed !== undefined &&
							typeof attempt.effectsSealed !== "boolean") ||
						(attempt.effectIds !== undefined &&
							(!Array.isArray(attempt.effectIds) ||
								attempt.effectIds.some(
									(id) => typeof id !== "string" || !id,
								))) ||
						(attempt.phase === "completed"
							? !attempt.usage ||
								(["inputTokens", "outputTokens", "totalTokens"] as const)
									.map((field) => attempt.usage![field])
									.some(
										(value) =>
											value !== null &&
											(!Number.isSafeInteger(value) || value < 0),
									)
							: attempt.usage !== null),
				) ||
				new Set(stored.attempts.map((attempt) => attempt.id)).size !==
					stored.attempts.length)
		) {
			throw new Error("Invalid durable Pi accounting checkpoint");
		}
		return stored ?? { version: 1, runId, attempts: [], fault: null };
	}

	/** Enrollment is anchored to this run's history, not the currently bound conversation. */
	async enrollDispatch(
		runId: string,
		enroll: () => Promise<void>,
	): Promise<void> {
		const checkpoint = await this.inspect(runId);
		if (checkpoint.attempts.length !== 0) return;
		if (checkpoint.fault) throw new PiAccountingError(checkpoint.fault);
		if (this.runId === runId && this.fault) throw this.fault;
		await enroll();
	}

	private async save(checkpoint: PiAccountingCheckpoint): Promise<void> {
		await this.storage.put(this.key(checkpoint.runId), checkpoint);
	}

	private assertHealthy(checkpoint: PiAccountingCheckpoint): void {
		if (this.fault) throw this.fault;
		if (checkpoint.fault) throw new PiAccountingError(checkpoint.fault);
	}

	private async fail(
		runId: string,
		cause: unknown,
		receiptFault = false,
	): Promise<never> {
		const error =
			cause instanceof PiAccountingError ? cause : new PiAccountingError(cause);
		if (this.runId === runId) this.fault = error;
		try {
			const checkpoint = await this.inspect(runId);
			if (error.message === INTERRUPTED_EFFECTS)
				console.error("[pi-accounting] interrupted effects fenced", {
					runId,
					attempts: checkpoint.attempts
						.filter(
							(attempt) => attempt.effectsStarted && !attempt.effectsSealed,
						)
						.map((attempt) => ({
							id: attempt.id,
							phase: attempt.phase,
							effectIds: attempt.effectIds,
							effectTools: attempt.effectTools,
						})),
				});
			checkpoint.receiptFault =
				receiptFault ||
				(checkpoint.fault === error.message &&
					checkpoint.receiptFault === true);
			checkpoint.fault = error.message;
			await this.save(checkpoint);
		} catch {
			// In-memory fence still prevents another call. A persisted started
			// attempt retains its reservation if storage itself is unavailable.
		}
		throw error;
	}

	async block(cause: unknown): Promise<never> {
		if (!this.runId) throw new PiAccountingError(cause);
		return this.fail(this.runId, cause);
	}

	private serialize<T>(operation: () => Promise<T>): Promise<T> {
		const pending = this.receiptFence.then(operation);
		this.receiptFence = pending.then(
			() => {},
			() => {},
		);
		return pending;
	}

	/** Bind each native Pi invocation, including retry and continuation. */
	async begin(runId: string | null | undefined): Promise<void> {
		return this.serialize(() => this.bindRun(runId));
	}

	private async bindRun(runId: string | null | undefined): Promise<void> {
		if (!runId?.trim())
			throw new Error("Pi accounting requires a run identity");
		if (this.runId !== runId) this.fault = null;
		this.runId = runId;
		this.activeAttempt = null;
		try {
			const checkpoint = await this.inspect(runId);
			await this.releaseReceiptConflict(checkpoint);
			this.assertHealthy(checkpoint);
			await this.authority.assertActive(runId);
			await this.flush(checkpoint);
		} catch (error) {
			return this.fail(runId, error);
		}
	}

	/** Earlier builds stored a rejected receipt as a run fault, which failed every
	 * later delivery of that run. The rejected receipt was never written and its
	 * response never reached Pi's tool phase, so the stored attempts still hold. */
	private async releaseReceiptConflict(
		checkpoint: PiAccountingCheckpoint,
	): Promise<void> {
		if (checkpoint.fault !== RECEIPT_CONFLICT) return;
		checkpoint.fault = null;
		delete checkpoint.receiptFault;
		await this.save(checkpoint);
		console.warn({
			event: "pi.inference_receipt_conflict_released",
			runId: checkpoint.runId,
		});
	}

	private async flush(checkpoint: PiAccountingCheckpoint): Promise<void> {
		for (const attempt of checkpoint.attempts) {
			if (
				(attempt.phase !== "completed" && attempt.phase !== "unknown") ||
				attempt.acknowledged
			)
				continue;
			await this.authority.recordStep({
				runId: checkpoint.runId,
				stepId: attempt.id,
				actualTokens: attempt.usage?.totalTokens ?? null,
			});
			attempt.acknowledged = true;
			await this.save(checkpoint);
		}
	}

	/** Reserve the next provider dispatch before native Pi enters inference. */
	async prepareStep(
		ctx: PiInferenceEstimate,
		policy: PiAccountingPolicy,
	): Promise<number> {
		return this.serialize(
			async () => (await this.prepareReservedStep(ctx, policy)).ordinal,
		);
	}

	/** Reservation and immutable ownership travel together, never through a later mutable capture. */
	async prepareProviderAttempt(
		runId: string,
		ctx: PiInferenceEstimate,
		policy: PiAccountingPolicy,
	): Promise<PiPreparedProviderAttempt> {
		return this.serialize(async () => {
			await this.bindRun(runId);
			return this.prepareReservedStep(ctx, policy);
		});
	}

	private async prepareReservedStep(
		ctx: PiInferenceEstimate,
		policy: PiAccountingPolicy,
	): Promise<PiPreparedProviderAttempt> {
		const runId = this.runId;
		if (!runId) throw new Error("Pi accounting invocation was not initialized");
		try {
			validatePiReservation(ctx, policy);
			const checkpoint = await this.inspect(runId);
			this.assertHealthy(checkpoint);
			await this.authority.assertActive(runId);
			await this.flush(checkpoint);
			for (const attempt of checkpoint.attempts) {
				if (attempt.phase !== "started") continue;
				if (attempt.effectsStarted && !attempt.effectsSealed)
					throw new Error(INTERRUPTED_EFFECTS);
				// A reset lost the provider receipt. Keep its reservation, distinct
				// from measured usage, before admitting a separately charged retry.
				attempt.phase = "unknown";
			}
			await this.save(checkpoint);
			await this.flush(checkpoint);
			const { attempt, ordinal } = preparePiReservation(
				checkpoint.attempts,
				ctx,
				policy,
			);
			await this.save(checkpoint);
			await this.authority.reserveStep({
				runId,
				stepId: attempt.id,
				estimatedTokens: attempt.estimatedTokens,
			});
			// Cancellation can arrive during reservation RPC.
			await this.authority.assertActive(runId);
			attempt.phase = "started";
			await this.save(checkpoint);
			this.liveProviderAttempts.add(attempt.id);
			this.activeAttempt = attempt.id;
			return {
				ordinal,
				providerAttempt: Object.freeze({ runId, attemptId: attempt.id }),
			};
		} catch (error) {
			return this.fail(runId, error);
		}
	}

	/** A reset during a tool effect cannot silently re-execute that effect. */
	async beforeToolCall(toolCallId?: string, toolName?: string): Promise<void> {
		if (!this.activeAttempt && toolCallId)
			await this.restoreAttemptForTool(toolCallId);
		if (toolName && isReplaySafeRecoveryTool(toolName)) {
			const checkpoint = await this.current();
			this.assertHealthy(checkpoint);
			await this.authority.assertActive(checkpoint.runId);
			return;
		}
		const operation = this.toolFence.then(() =>
			this.serialize(() => this.persistToolFence(toolCallId, toolName)),
		);
		this.toolFence = operation.catch(() => {});
		return operation;
	}

	private async persistToolFence(
		toolCallId?: string,
		toolName?: string,
	): Promise<void> {
		try {
			const checkpoint = await this.current();
			this.assertHealthy(checkpoint);
			await this.authority.assertActive(checkpoint.runId);
			const owners = toolCallId
				? checkpoint.attempts.filter(
						(item) =>
							item.generatedToolCallIds?.includes(toolCallId) ||
							item.effectIds?.includes(toolCallId),
					)
				: [];
			if (owners.length > 1)
				throw new Error("Tool call has ambiguous durable inference attempt");
			const attempt =
				owners[0] ??
				checkpoint.attempts.find((item) => item.id === this.activeAttempt);
			if (!attempt)
				throw new Error("Tool call has no durable inference attempt");
			attempt.effectsStarted = true;
			if (toolCallId)
				attempt.effectIds = [
					...new Set([...(attempt.effectIds ?? []), toolCallId]),
				];
			if (toolCallId && toolName)
				attempt.effectTools = {
					...attempt.effectTools,
					[toolCallId]: toolName,
				};
			await this.save(checkpoint);
		} catch (error) {
			return this.block(error);
		}
	}

	/** Capture once before dispatch, never when its asynchronous receipt returns. */
	async captureProviderAttempt(): Promise<Readonly<PiProviderAttempt>> {
		const runId = this.runId,
			attemptId = this.activeAttempt;
		if (!runId || !attemptId)
			throw new PiAccountingError("Provider dispatch has no prepared attempt");
		const checkpoint = await this.inspect(runId);
		const attempt = checkpoint.attempts.find((item) => item.id === attemptId);
		if (!attempt || attempt.phase !== "started")
			throw new PiAccountingError(
				"Provider dispatch has no started reserved attempt",
			);
		return Object.freeze({ runId, attemptId });
	}

	/** Usage acknowledges only the captured original reservation, even after rebind or cancellation. */
	async recordProviderUsage(
		usage: FacetTurnUsage,
		toolCallIds: string[],
		original: PiProviderAttempt,
	): Promise<void> {
		const captured = Object.freeze({
			runId: original?.runId,
			attemptId: original?.attemptId,
		});
		const receivedUsage = { ...usage },
			receivedCalls = [...toolCallIds];
		return this.serialize(async () => {
			try {
				await this.persistProviderReceipt(
					receivedUsage,
					receivedCalls,
					captured,
				);
			} finally {
				this.liveProviderAttempts.delete(captured.attemptId);
			}
		});
	}

	/** A Pi tool task can recover after the provider phase; bind its exact stored attempt. */
	async restoreAttemptForTool(toolCallId: string): Promise<void> {
		const checkpoint = await this.current();
		this.assertHealthy(checkpoint);
		const candidates = checkpoint.attempts.filter(
			(attempt) =>
				attempt.generatedToolCallIds?.includes(toolCallId) ||
				attempt.effectIds?.includes(toolCallId),
		);
		if (candidates.length !== 1)
			return this.block(
				new Error(
					"Tool call has missing or ambiguous durable inference attempt",
				),
			);
		const candidate = candidates[0];
		if (!candidate)
			return this.block(
				new Error("Tool call has no durable inference attempt"),
			);
		this.activeAttempt = candidate.id;
	}

	private async persistProviderReceipt(
		usage: FacetTurnUsage,
		generatedToolCallIds: string[],
		original: PiProviderAttempt,
	): Promise<void> {
		if (!original?.runId?.trim() || !original.attemptId?.trim())
			throw new PiAccountingError(
				"Step receipt has no original provider attempt",
			);
		const { runId, attemptId } = original;
		let receiptPersisted = false;
		let existingFault: Error | null = null;
		try {
			const checkpoint = await this.inspect(runId);
			existingFault =
				(this.runId === runId ? this.fault : null) ??
				(checkpoint.fault ? new PiAccountingError(checkpoint.fault) : null);
			const attempt = checkpoint.attempts.find((item) => item.id === attemptId);
			if (
				applyPiProviderReceipt(
					attempt,
					usage,
					generatedToolCallIds,
					original,
					this.runId,
				)
			)
				await this.save(checkpoint);
			receiptPersisted = true;
			// A replay may still need to retry a lost parent acknowledgement.
			await this.flush(checkpoint);
		} catch (error) {
			if (
				error instanceof PiAccountingError &&
				error.message === RECEIPT_CONFLICT
			)
				throw error;
			return this.fail(runId, error, receiptPersisted && !existingFault);
		}
		if (existingFault) throw existingFault;
	}

	private async current(): Promise<PiAccountingCheckpoint> {
		if (!this.runId)
			throw new Error("Pi accounting invocation was not initialized");
		return this.inspect(this.runId);
	}

	async assertComplete(options?: {
		recoverInterrupted: boolean;
	}): Promise<void> {
		return this.serialize(() => this.sealComplete(options?.recoverInterrupted));
	}

	private async sealComplete(recoverInterrupted = false): Promise<void> {
		const checkpoint = await this.current();
		this.assertHealthy(checkpoint);
		if (recoverInterrupted) {
			// A prepared attempt never reached the provider. Retire its intent
			// once Pi has an owned answer. A budget reservation already made for
			// it remains in the separate budget ledger.
			const attempts = checkpoint.attempts.filter(
				(attempt) =>
					attempt.phase !== "prepared" ||
					attempt.effectsStarted ||
					attempt.acknowledged,
			);
			let recovered = attempts.length !== checkpoint.attempts.length;
			checkpoint.attempts = attempts;
			for (const attempt of checkpoint.attempts) {
				if (
					(attempt.phase !== "started" && attempt.phase !== "unknown") ||
					this.liveProviderAttempts.has(attempt.id) ||
					attempt.interruptedReceiptSealed
				)
					continue;
				if (attempt.effectsStarted && !attempt.effectsSealed)
					throw new Error(INTERRUPTED_EFFECTS);
				// Pi retained the owned answer. Preserve any interrupted call's
				// reservation and acknowledge it with unknown usage before sealing.
				attempt.phase = "unknown";
				attempt.interruptedReceiptSealed = true;
				recovered = true;
			}
			if (recovered) await this.save(checkpoint);
		}
		await this.flush(checkpoint);
		if (
			checkpoint.attempts.some(
				(attempt) =>
					attempt.phase === "started" || attempt.phase === "prepared",
			)
		)
			throw new Error("Inference ended without a durable usage receipt");
		for (const attempt of checkpoint.attempts) attempt.effectsSealed = true;
		await this.save(checkpoint);
	}

	async usage(): Promise<FacetTurnUsage> {
		const checkpoint = await this.current();
		const result = emptyFacetTurnUsage();
		if (checkpoint.attempts.length === 0) return result;
		for (const field of [
			"inputTokens",
			"outputTokens",
			"totalTokens",
		] as const) {
			if (checkpoint.attempts.some((attempt) => attempt.usage?.[field] == null))
				continue;
			result[field] = checkpoint.attempts.reduce(
				(sum, attempt) => sum + (attempt.usage?.[field] ?? 0),
				0,
			);
		}
		return result;
	}

	/** Reconcile exact durable executions without replay; provider usage stays unknown and reserved. */
	async reconcileEffects(
		runId: string,
		partialParts: UIMessage["parts"] = [],
	): Promise<ReconciledToolEffect[]> {
		return this.serialize(() =>
			this.reconcileStoredEffects(runId, partialParts),
		);
	}

	private async reconcileStoredEffects(
		runId: string,
		partialParts: UIMessage["parts"],
	): Promise<ReconciledToolEffect[]> {
		const checkpoint = await this.inspect(runId);
		if (checkpoint.fault && checkpoint.fault !== INTERRUPTED_EFFECTS) return [];
		if (
			!checkpoint.attempts.some(
				(attempt) => attempt.effectsStarted && !attempt.effectsSealed,
			)
		)
			return checkpoint.recoveredEffects ?? [];
		await this.authority.assertActive(runId);
		const terminalIds = terminalToolCallIds(partialParts);
		for (const attempt of checkpoint.attempts) {
			if (!attempt.effectsStarted || attempt.effectsSealed) continue;
			if (!attempt.effectIds?.length) return [];
			const resolved = await reconcileToolEffects(
				attempt.effectIds,
				terminalIds,
				(toolCallId) => this.authority.reconcileEffect?.(runId, toolCallId),
			);
			if (!resolved) return [];
			checkpoint.recoveredEffects = [
				...(checkpoint.recoveredEffects ?? []),
				...resolved,
			];
			attempt.effectsSealed = true;
		}
		if (checkpoint.fault === INTERRUPTED_EFFECTS) {
			checkpoint.fault = null;
			if (this.runId === runId) this.fault = null;
		}
		await this.save(checkpoint);
		return checkpoint.recoveredEffects ?? [];
	}
}
