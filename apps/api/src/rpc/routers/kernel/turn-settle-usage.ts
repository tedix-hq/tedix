import { traceBundleId as buildTraceBundleId } from "@tedix/context-core/harness-version";
import { getKernelRuntimeRun } from "@tedix/db/queries/kernel-run-reads";
import { priceKernelUsage } from "../../../services/provider-model-pricing";
import type { TurnSettlementOptions } from "./turn-terminal-metadata";
import { compactRouteDecision } from "./turn-terminal-evidence";
import { aggregateTurnUsage } from "./turn-usage";
import type {
	KernelTurnWorkDeps,
	KernelTurnWorkInput,
} from "./turn-work-contracts";

export function readTurnSettlementInputs(
	deps: KernelTurnWorkDeps,
	input: KernelTurnWorkInput,
	options: TurnSettlementOptions,
) {
	const { organizationId, runId } = input;
	const { executionAttempts } = options;
	const { kernelHarnessVersionWork } = options.evidence;
	// Three independent reads the terminal metadata needs, in flight together:
	// the harness version (started after the kernel returned), the usage price
	// (D1 rate lookups per attempt) and the current run row (metadata merge +
	// cancel gate below). No write touches the run row between here and the
	// cancel gate, so reading it before pricing observes the same state.
	return Promise.all([
		kernelHarnessVersionWork,
		priceKernelUsage(deps.env, { attempts: executionAttempts }),
		getKernelRuntimeRun(deps.db, { id: runId, organizationId }).catch(
			() => undefined,
		),
	]);
}

export function summarizeTurnSettlementUsage(
	runId: string,
	options: TurnSettlementOptions,
	[kernelHarnessVersion, price]: Awaited<
		ReturnType<typeof readTurnSettlementInputs>
	>,
) {
	const { kernelResult, executionAttempts } = options;
	const traceBundleId = kernelHarnessVersion ? buildTraceBundleId(runId) : null;
	// Aggregate routing, ranking, and post-route judgments from unique receipts.
	// Missing provider counters stay unknown instead of understating turn usage.
	const routeUsage = aggregateTurnUsage(
		kernelResult?.routeUsage,
		executionAttempts,
	);
	// Route-decision half of the orchestration trace: a compact snapshot of the
	// kernel's typed route decision for the terminal event payload. Null only
	// when the planner produced no route (model unavailable) — every routed turn
	// (answer_in_home included) carries it.
	const routeDecision = compactRouteDecision(kernelResult?.route);
	// Complete turn total is known only when every execution reports usage.
	const turnTokensUsed: number | null =
		routeUsage?.inputTokens !== null &&
		routeUsage?.outputTokens !== null &&
		routeUsage !== null
			? (routeUsage.inputTokens ?? 0) + (routeUsage.outputTokens ?? 0) || null
			: null;
	const modelCostUsd = price.costUsd;
	return {
		kernelHarnessVersion,
		traceBundleId,
		routeUsage,
		routeDecision,
		turnTokensUsed,
		modelCostUsd,
		price,
	};
}

export type TurnSettlementUsage = ReturnType<
	typeof summarizeTurnSettlementUsage
>;
