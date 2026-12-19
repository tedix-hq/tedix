import { wrapUntrustedInput } from "@tedix/chat-transport/untrusted-input";
import type { FacetWorkflowTurnInput } from "./chat-turn-input";
import {
	COMPUTER_EXECUTION_WAKE_DEADLINE_MS,
	computerExecutionWakeKey,
	formatComputerExecutionWake,
	type ComputerExecutionWakeRecord,
} from "./computer-execution-wake";
import {
	assertComputerSegmentExecution,
	computerContinuationIdentity,
	computerSegmentNumber,
	failComputerContinuation,
} from "./computer-workflow-continuation-checks";
import type { ComputerContinuationReadDeps } from "./computer-workflow-observation";
import {
	computerSegmentKey,
	hasPendingComputerExecutions,
	type ComputerWorkflowSegmentResult,
} from "./computer-workflow-segment";

type Storage = Pick<DurableObjectStorage, "get" | "put" | "list" | "delete">;

interface ContinuationRun {
	identity: string;
	activeSegment: number;
}

// Work-owned native commands use durable Workflow sleeps. The conversation
// alarm has a separate cadence; increasing its backoff here delayed handoff
// long after commands had finished.
const COMPUTER_WORKFLOW_OBSERVATION_DELAY_SECONDS = 30;

const runKey = (runId: string) => `computer-continuation:${runId}`;

/** Durable segment receipts; the caller owns admission before every operation. */
export class ComputerWorkflowContinuation {
	constructor(
		private readonly storage: Storage,
		private readonly now: () => number = Date.now,
	) {}

	private async run(input: FacetWorkflowTurnInput): Promise<ContinuationRun> {
		if (!input.workItemId || !input.homeRunId)
			failComputerContinuation("missing delegated identity");
		const segment = computerSegmentNumber(input);
		const existing = await this.storage.get<ContinuationRun>(
			runKey(input.runId),
		);
		if (existing) {
			if (existing.identity !== computerContinuationIdentity(input))
				failComputerContinuation("original run identity changed");
			return existing;
		}
		if (segment !== 0)
			failComputerContinuation("original run checkpoint missing");
		const created = {
			identity: computerContinuationIdentity(input),
			activeSegment: 0,
		};
		await this.storage.put(runKey(input.runId), created);
		return created;
	}

	private async executions(
		input: FacetWorkflowTurnInput,
		includeCollected = false,
	) {
		const records = await this.storage.list<ComputerExecutionWakeRecord>({
			prefix: "computer-exec-wake:",
		});
		return [...records.values()].filter(
			(record) =>
				record.launchedByRunId === input.runId &&
				(includeCollected || !record.collectedByRunId) &&
				record.computerContinuation === computerSegmentNumber(input),
		);
	}

	/** Detach persists identity before the running receipt is returned to the model. */
	async register(record: ComputerExecutionWakeRecord): Promise<void> {
		const existing = await this.storage.get<ComputerExecutionWakeRecord>(
			computerExecutionWakeKey(record.executionId),
		);
		if (existing) {
			if (
				existing.launchedByRunId !== record.launchedByRunId ||
				existing.workItemId !== record.workItemId ||
				existing.homeRunId !== record.homeRunId ||
				existing.sessionKey !== record.sessionKey ||
				existing.environment.leaseId !== record.environment.leaseId
			)
				failComputerContinuation(
					"execution identity changed during detach replay",
				);
			return;
		}
		const run = record.launchedByRunId
			? await this.storage.get<ContinuationRun>(runKey(record.launchedByRunId))
			: undefined;
		await this.storage.put(computerExecutionWakeKey(record.executionId), {
			...record,
			...(run ? { computerContinuation: run.activeSegment } : {}),
		});
	}

	async hasExecutions(input: FacetWorkflowTurnInput): Promise<boolean> {
		return (await this.executions(input)).length > 0;
	}

	async prepare(
		input: FacetWorkflowTurnInput,
		deps: ComputerContinuationReadDeps,
	): Promise<{
		cached?: ComputerWorkflowSegmentResult;
		completionText?: string;
	}> {
		const run = await this.run(input);
		const segment = computerSegmentNumber(input);
		const cached = await this.storage.get<ComputerWorkflowSegmentResult>(
			computerSegmentKey(input.runId, segment),
		);
		if (cached?.failureReason) throw new Error(cached.failureReason);
		if (cached) return { cached };
		if (segment < run.activeSegment || segment > run.activeSegment + 1)
			failComputerContinuation("out-of-order segment");
		// A deploy can interrupt after detach but before the facet returns. The
		// command is already real: recover its wait, never repeat that model segment.
		const outstanding = await this.executions(input, true);
		if (outstanding.length) {
			for (const record of outstanding)
				assertComputerSegmentExecution(input, record, segment);
			const recovered: ComputerWorkflowSegmentResult = {
				text: "Waiting for the existing native command after interrupted turn delivery.",
				stopReason: "computer_pending",
				toolCalls: [],
				pendingComputerExecutions: outstanding.map(
					(record) => record.executionId,
				),
			};
			await this.storage.put(
				computerSegmentKey(input.runId, segment),
				recovered,
			);
			return { cached: recovered };
		}
		let completionText: string | undefined;
		if (segment > 0) {
			const previous = await this.storage.get<ComputerWorkflowSegmentResult>(
				computerSegmentKey(input.runId, segment - 1),
			);
			if (!previous?.pendingComputerExecutions?.length)
				failComputerContinuation("previous pending segment missing");
			const status = await this.read(
				{
					...input,
					computerContinuation: segment - 1,
					executionIds: previous.pendingComputerExecutions,
				},
				deps,
			);
			if (!status.ready)
				failComputerContinuation("previous command is not terminal");
			const completed = [];
			for (const id of previous.pendingComputerExecutions) {
				const record = await this.storage.get<ComputerExecutionWakeRecord>(
					computerExecutionWakeKey(id),
				);
				assertComputerSegmentExecution(input, record, segment - 1);
				if (!record.terminalReceipt)
					failComputerContinuation("previous command is not terminal");
				completed.push(
					formatComputerExecutionWake(
						record,
						record.terminalReceipt,
						this.now(),
					),
				);
			}
			completionText = wrapUntrustedInput(
				completed.join("\n\n"),
				"computer_execution",
			);
		}
		await this.storage.put(runKey(input.runId), {
			...run,
			activeSegment: segment,
		});
		return { completionText };
	}

	async checkpoint(
		input: FacetWorkflowTurnInput,
		result: ComputerWorkflowSegmentResult,
	): Promise<ComputerWorkflowSegmentResult> {
		await this.run(input);
		const segment = computerSegmentNumber(input);
		const key = computerSegmentKey(input.runId, segment);
		const cached = await this.storage.get<ComputerWorkflowSegmentResult>(key);
		if (cached) return cached;
		const executions = await this.executions(input);
		for (const record of executions)
			assertComputerSegmentExecution(input, record, segment);
		const checkpoint = executions.length
			? {
					...result,
					stopReason: "computer_pending",
					pendingComputerExecutions: executions.map(
						(record) => record.executionId,
					),
				}
			: result;
		await this.storage.put(key, checkpoint);
		return checkpoint;
	}

	/** A known facet failure is not an interrupted-result recovery. */
	async recordFailure(
		input: FacetWorkflowTurnInput,
		failureReason: string,
	): Promise<void> {
		if (!(await this.executions(input, true)).length) return;
		await this.storage.put(
			computerSegmentKey(input.runId, computerSegmentNumber(input)),
			{
				text: "",
				stopReason: "failed",
				toolCalls: [],
				failureReason,
			} satisfies ComputerWorkflowSegmentResult,
		);
	}

	/** Persist-first: a retry of either a pending or final result never runs inference. */
	async settle(
		input: FacetWorkflowTurnInput,
		result: ComputerWorkflowSegmentResult,
		commit: (segment: ComputerWorkflowSegmentResult) => Promise<void>,
	): Promise<ComputerWorkflowSegmentResult> {
		const segment = await this.checkpoint(input, result);
		if (!hasPendingComputerExecutions(segment)) {
			await commit(segment);
			// Keep segment checkpoints for RPC retries, but retire the active watch
			// index only after the canonical final commit succeeded. Full process
			// evidence remains in its separately retained workstation artifacts.
			const records = await this.storage.list<ComputerExecutionWakeRecord>({
				prefix: "computer-exec-wake:",
			});
			for (const [key, record] of records) {
				if (
					record.launchedByRunId === input.runId &&
					record.workItemId === input.workItemId
				)
					await this.storage.delete(key);
			}
		}
		return segment;
	}

	async read(
		input: FacetWorkflowTurnInput & { executionIds: string[] },
		deps: ComputerContinuationReadDeps,
	): Promise<{ ready: boolean; retryAfterSeconds: number }> {
		await this.run(input);
		const segmentNumber = computerSegmentNumber(input);
		const segment = await this.storage.get<ComputerWorkflowSegmentResult>(
			computerSegmentKey(input.runId, segmentNumber),
		);
		const expected = segment?.pendingComputerExecutions;
		if (
			!expected?.length ||
			JSON.stringify([...expected].sort()) !==
				JSON.stringify([...input.executionIds].sort())
		)
			failComputerContinuation(
				"execution list differs from persisted pending segment",
			);
		const selected = await deps.selected();
		if (selected.ownerRunId !== input.runId)
			failComputerContinuation("computer owner changed");
		let ready = true;
		const records: { id: string; record: ComputerExecutionWakeRecord }[] = [];
		for (const id of expected) {
			const record = await this.storage.get<ComputerExecutionWakeRecord>(
				computerExecutionWakeKey(id),
			);
			assertComputerSegmentExecution(input, record, segmentNumber);
			if (
				!selected.environment ||
				selected.environment.leaseId !== record.environment.leaseId
			)
				failComputerContinuation(
					"original computer lease changed or disappeared",
				);
			records.push({ id, record });
		}
		await deps.observationStarted?.();
		for (const { id, record } of records) {
			if (record.terminalReceipt) continue;
			const receipt = await deps.read(record);
			if (receipt.found === false)
				failComputerContinuation(
					"computer no longer knows the original execution",
				);
			if (receipt.ok === false || receipt.error) {
				throw new Error(
					`Computer execution status read failed: ${String(receipt.error ?? "unavailable")}`,
				);
			}
			if (receipt.terminal === true) {
				await this.storage.put(computerExecutionWakeKey(id), {
					...record,
					terminalReceipt: receipt,
				});
			} else if (
				this.now() - record.detachedAt >=
				COMPUTER_EXECUTION_WAKE_DEADLINE_MS
			) {
				failComputerContinuation(
					"execution exceeded six-hour deadline without terminal evidence",
				);
			} else if (
				receipt.status === "running" ||
				receipt.status === "queued" ||
				receipt.running === true
			) {
				ready = false;
				const attempt = record.attempt + 1;
				await this.storage.put(computerExecutionWakeKey(id), {
					...record,
					attempt,
				});
			} else
				throw new Error(
					"Computer execution status read returned no running or terminal observation",
				);
		}
		return {
			ready,
			retryAfterSeconds: COMPUTER_WORKFLOW_OBSERVATION_DELAY_SECONDS,
		};
	}
}
