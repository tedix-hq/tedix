import {
	observerToolEvidenceFromSteps,
	type ObserverToolExecutionEvidence,
} from "./observer-execution-evidence";
import type { RuntimeTraceHost } from "./runtime-trace-host";
import { summarizeToolSteps } from "./step-telemetry";
import type { TraceToolStep } from "./trace-bundle-writer";

export const runtimeTraceBuffer = {
	/**
	 * Record (merge) a run's rationale-record + artifact ids into the bounded
	 * {@link State.pendingTraceIds} ring so {@link emitTraceBundleForRun} can
	 * reference them. Idempotent: ids are unioned into any existing entry for the
	 * same runId (queue retries re-run the bridge with the same deterministic
	 * ids). The ring is pruned to {@link MAX_PENDING_TRACE_IDS} (newest kept).
	 */

	recordPendingTraceIds(
		this: RuntimeTraceHost,
		runId: string,
		rationaleRecordIds: string[],
		artifactIds: string[],
	): void {
		const dedupe = (ids: string[]): string[] => {
			const seen = new Set<string>();
			const out: string[] = [];
			for (const id of ids) {
				if (!id || seen.has(id)) continue;
				seen.add(id);
				out.push(id);
			}
			return out;
		};
		const pending = [...(this.state.pendingTraceIds ?? [])];
		const idx = pending.findIndex((p) => p.runId === runId);
		if (idx >= 0) {
			const existing = pending[idx]!;
			pending[idx] = {
				runId,
				rationaleRecordIds: dedupe([
					...existing.rationaleRecordIds,
					...rationaleRecordIds,
				]),
				artifactIds: dedupe([...existing.artifactIds, ...artifactIds]),
			};
		} else {
			pending.push({
				runId,
				rationaleRecordIds: dedupe(rationaleRecordIds),
				artifactIds: dedupe(artifactIds),
			});
		}
		this.setState({
			...this.state,
			pendingTraceIds: pending.slice(-this.MAX_PENDING_TRACE_IDS),
		});
	},

	/** Read collected rationale + artifact ids for a run (empty if none yet). */

	getPendingTraceIds(
		this: RuntimeTraceHost,
		runId: string,
	): {
		rationaleRecordIds: string[];
		artifactIds: string[];
	} {
		const entry = (this.state.pendingTraceIds ?? []).find(
			(p) => p.runId === runId,
		);
		return {
			rationaleRecordIds: entry?.rationaleRecordIds ?? [],
			artifactIds: entry?.artifactIds ?? [],
		};
	},

	/** Append one step's tool/usage telemetry to the per-run buffer (bounded ring). */

	bufferToolStep(
		this: RuntimeTraceHost,
		runId: string,
		step: TraceToolStep,
	): void {
		const pending = [...(this.state.pendingToolSteps ?? [])];
		const idx = pending.findIndex((p) => p.runId === runId);
		if (idx >= 0) {
			pending[idx] = { runId, steps: [...pending[idx]!.steps, step] };
		} else {
			pending.push({ runId, steps: [step] });
		}
		this.setState({
			...this.state,
			pendingToolSteps: pending.slice(-this.MAX_PENDING_TRACE_IDS),
		});
	},

	/**
	 * Capture one ConversationFacet proxy invocation in the same durable per-run
	 * buffer used by parent-loop step telemetry. Facets do not invoke the
	 * parent's `onStepFinish`, so without this seam every post-cutover episode
	 * had a run link but zero tool-call refs. One synthetic step per proxy call
	 * preserves invocation order and keeps the existing ref grammar
	 * (`{runId}:step:{n}:0:{toolName}`). The miner later resolves the runtime
	 * name to a unique canonical `app_tools.id` or refuses the pattern.
	 */

	bufferFacetToolCall(
		this: RuntimeTraceHost,
		runId: string,
		toolName: string,
	): number {
		const nextStep =
			this.peekPendingToolSteps(runId).reduce(
				(max, step) => Math.max(max, step.stepNumber),
				-1,
			) + 1;
		this.bufferToolStep(runId, {
			stepNumber: nextStep,
			finishReason: "facet-tool-proxy",
			toolNames: [toolName],
			toolCallCount: 1,
			// The start boundary is captured before execution so thrown/evicted calls
			// remain visible. Outcome-specific evidence lives in the tool ledger.
			toolResultCount: 0,
		});
		return nextStep;
	},

	/**
	 * Mark the proxy result in the trace buffer. The facet's native provider
	 * settlement mirrors the canonical model round (including usage and every
	 * tool call); emitting another synthetic step.completed here would double
	 * count both rounds and tools.
	 */

	async completeFacetToolCall(
		this: RuntimeTraceHost,
		input: {
			runId: string;
			stepNumber: number;
			toolName: string;
			finishReason: string;
			resultDigest?: string;
		},
	): Promise<void> {
		const pending = [...(this.state.pendingToolSteps ?? [])];
		const runIndex = pending.findIndex((entry) => entry.runId === input.runId);
		if (runIndex >= 0) {
			const entry = pending[runIndex]!;
			pending[runIndex] = {
				runId: entry.runId,
				steps: entry.steps.map((step) =>
					step.stepNumber === input.stepNumber
						? {
								...step,
								finishReason: input.finishReason,
								toolResultCount: 1,
								...(input.resultDigest
									? { resultDigest: input.resultDigest }
									: {}),
							}
						: step,
				),
			};
			this.setState({ ...this.state, pendingToolSteps: pending });
		}
	},

	/**
	 * Non-destructively sum the tool RESULTS the run received across all buffered
	 * steps. Read-only (unlike {@link takePendingToolSteps}, which the bundle
	 * writer consumes), so {@link scoreTurn} can use it as the live-turn grounding
	 * signal without racing the bundle writer that runs in the same callback.
	 */

	peekToolResultCount(this: RuntimeTraceHost, runId: string): number {
		const entry = (this.state.pendingToolSteps ?? []).find(
			(p) => p.runId === runId,
		);
		if (!entry) return 0;
		return entry.steps.reduce(
			(sum, step) => sum + (step.toolResultCount ?? 0),
			0,
		);
	},

	/**
	 * Non-destructively sum `usage.totalTokens` across all buffered steps for
	 * a run. Mirrors the `scores.json` accumulator in `assembleTraceBundleFiles`
	 * without consuming the step buffer (read-only, safe to call before
	 * `takePendingToolSteps`). Returns `null` when no step telemetry exists so
	 * callers can apply the null-absent invariant (0 tokens ≠ "no data").
	 */

	peekTotalTokens(this: RuntimeTraceHost, runId: string): number | null {
		const entry = (this.state.pendingToolSteps ?? []).find(
			(p) => p.runId === runId,
		);
		if (!entry || entry.steps.length === 0) return null;
		const total = summarizeToolSteps(entry.steps).totalTokens;
		return total != null && total > 0 ? total : null;
	},

	/**
	 * Non-destructively read the per-run buffered tool steps. Read-only (unlike
	 * {@link takePendingToolSteps}, which the bundle writer consumes), so the
	 * canonical BodyExecutionResult.usage can be summed from the SAME step
	 * telemetry without racing or pre-consuming the buffer the trace-bundle writer
	 * still needs.
	 */

	peekPendingToolSteps(this: RuntimeTraceHost, runId: string): TraceToolStep[] {
		return (
			(this.state.pendingToolSteps ?? []).find((p) => p.runId === runId)
				?.steps ?? []
		);
	},

	/**
	 * Did any facet tool proxy call in this run end in a FAILURE finish reason?
	 * `executeFacetTool` is the authoritative boundary every facet tool call
	 * crosses; it stamps `facet-tool-error` (the tool's `execute()` threw / the
	 * proxy transport failed) or `facet-tool-unavailable` (no live registry) onto
	 * the buffered step. Tool errors are otherwise fail-soft — returned to the
	 * model as a `{ error }` object, never thrown — so this durable step buffer is
	 * the ONLY surviving failure signal a silent (no-prose) cron turn leaves
	 * behind. Read-only; called before {@link commitAssistantTurn} consumes the
	 * buffer, so the steps are still intact. See the tool-failure guard in
	 * `runFacetWorkflowTurnImpl`.
	 */

	runHadFacetToolError(this: RuntimeTraceHost, runId: string): boolean {
		return this.peekPendingToolSteps(runId).some(
			(step) =>
				step.finishReason === "facet-tool-error" ||
				step.finishReason === "facet-tool-unavailable" ||
				step.finishReason === "facet-tool-authority-denied",
		);
	},

	/**
	 * WS1 (decision↔execution coupling): span-checkable tool-call refs for a
	 * run, derived non-destructively from the per-run step buffer. Shape:
	 * `{runId}:step:{stepNumber}:{index}:{toolName}` — checkable against the
	 * run's `step.completed` ledger events. Bounded to 64 refs. MUST be read
	 * BEFORE the trace-bundle writer consumes the buffer
	 * (`takePendingToolSteps`); the workflow-commit path therefore captures the
	 * refs before `onLedgerMirror` runs.
	 */

	toolCallRefsForRun(this: RuntimeTraceHost, runId: string): string[] {
		const refs: string[] = [];
		for (const step of this.peekPendingToolSteps(runId)) {
			step.toolNames.forEach((toolName, index) => {
				if (refs.length >= 64) return;
				refs.push(`${runId}:step:${step.stepNumber}:${index}:${toolName}`);
			});
			if (refs.length >= 64) break;
		}
		return refs;
	},

	/** Content-free tool outcomes for the after-turn Observer. */

	toolExecutionEvidenceForRun(
		this: RuntimeTraceHost,
		runId: string,
	): ObserverToolExecutionEvidence[] {
		return observerToolEvidenceFromSteps(
			runId,
			this.peekPendingToolSteps(runId),
		);
	},

	/** Read + clear the per-run tool-step buffer (consumed once by the bundle writer). */

	takePendingToolSteps(this: RuntimeTraceHost, runId: string): TraceToolStep[] {
		const all = this.state.pendingToolSteps ?? [];
		const entry = all.find((p) => p.runId === runId);
		if (!entry) return [];
		this.setState({
			...this.state,
			pendingToolSteps: all.filter((p) => p.runId !== runId),
		});
		return entry.steps;
	},
};
