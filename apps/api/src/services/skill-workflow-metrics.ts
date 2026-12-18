import type {
	SkillWorkflowReliability,
	SkillWorkflowStep,
	SkillWorkflowToolCall,
} from "@tedix/api-contract/schemas/skill-move-schemas";
import type { SkillRunCostSummary } from "@tedix/api-contract/schemas/skill-run-schemas";
import { readPinnedCapabilityManifest } from "@tedix/api-contract/utils/skill-manifest";
import type { SkillRunSummaryRow } from "@tedix/db/queries/skill-runs/list";
import type { SkillRun } from "@tedix/db/schema/cognitive";

/**
 * Roll one run's parsed step/call evidence into the schemaVersion-1 cost
 * summary persisted on `skill_runs.cost_summary` at the first terminal
 * observation. Only the run's current execution epoch contributes after a
 * restart. Pure over the `parseSkillWorkflowRecords` projection so the rollup
 * stays consistent with inspection and reliability views.
 */
export function computeSkillRunCostSummary(args: {
	steps: SkillWorkflowStep[];
	toolCalls: SkillWorkflowToolCall[];
	executionEpoch: number;
	startedAt: string | null;
	completedAt: string | null;
}): SkillRunCostSummary {
	const currentSteps = args.steps.filter(
		(step) => step.executionEpoch === args.executionEpoch,
	);
	const currentToolCalls = args.toolCalls.filter(
		(call) => call.executionEpoch === args.executionEpoch,
	);
	const attemptRecords = currentSteps.filter((step) => step.kind === "attempt");
	// Tool calls nest under a step attempt and rollbacks are compensation
	// evidence — neither introduces a new semantic step.
	const stepIdentities = new Set(
		currentSteps
			.filter((step) => step.kind !== "tool_call" && step.kind !== "rollback")
			.map(
				(step) => `${step.executionEpoch}\u0000${step.name}\u0000${step.count}`,
			),
	);
	const namespaceCounts = new Map<string, number>();
	for (const call of currentToolCalls) {
		const namespace = call.namespace ?? "unknown";
		namespaceCounts.set(namespace, (namespaceCounts.get(namespace) ?? 0) + 1);
	}
	const toolCallsByNamespace = Object.fromEntries(namespaceCounts);
	return {
		schemaVersion: 1,
		steps: stepIdentities.size,
		attempts: attemptRecords.length,
		retries: attemptRecords.filter((step) => (step.attempt ?? 1) > 1).length,
		toolCalls: currentToolCalls.length,
		toolCallsByNamespace,
		stepDurationMs: attemptRecords.reduce(
			(sum, { durationMs }) =>
				durationMs != null && Number.isFinite(durationMs) && durationMs >= 0
					? sum + durationMs
					: sum,
			0,
		),
		wallMs: durationMs(args),
	};
}

function durationMs(run: {
	startedAt: string | null;
	completedAt: string | null;
}): number | null {
	if (!run.startedAt || !run.completedAt) return null;
	const start = Date.parse(run.startedAt);
	const end = Date.parse(run.completedAt);
	return Number.isFinite(start) && Number.isFinite(end) && end >= start
		? end - start
		: null;
}

export function aggregateSkillWorkflowReliability(args: {
	runs: Array<SkillRunSummaryRow | SkillRun>;
	steps: SkillWorkflowStep[];
	skillId?: string | null;
	tediId?: string | null;
	warnings?: string[];
}): SkillWorkflowReliability {
	const completedCount = args.runs.filter(
		(run) => run.status === "completed",
	).length;
	const failedCount = args.runs.filter((run) => run.status === "failed").length;
	const canceledCount = args.runs.filter(
		(run) => run.status === "canceled",
	).length;
	const terminalCount = completedCount + failedCount + canceledCount;
	const terminalRuns = args.runs.filter(
		(
			run,
		): run is (SkillRunSummaryRow | SkillRun) & {
			status: "completed" | "failed" | "canceled";
		} =>
			run.status === "completed" ||
			run.status === "failed" ||
			run.status === "canceled",
	);
	const expectedOutcomeRows = terminalRuns.map((run) => {
		const policy = readPinnedCapabilityManifest(
			run.capabilityManifest,
		)?.reliability;
		const selector = policy ? run.params?.[policy.parameter] : undefined;
		const expected =
			policy &&
			(typeof selector === "string" ||
				typeof selector === "number" ||
				typeof selector === "boolean") &&
			Object.hasOwn(policy.expectedTerminalStatuses, String(selector))
				? policy.expectedTerminalStatuses[String(selector)]!
				: "completed";
		return {
			runId: run.id,
			expected,
			actual: run.status,
			matched: expected === run.status,
		};
	});
	const matchedCount = expectedOutcomeRows.filter((row) => row.matched).length;
	const durations = args.runs
		.map(durationMs)
		.filter((value): value is number => value != null);
	const failures = new Map<
		string,
		{ name: string; count: number; failures: number }
	>();
	for (const step of args.steps) {
		if (
			step.kind !== "attempt" ||
			(step.status !== "failed" && step.outcome !== "failure")
		) {
			continue;
		}
		const key = `${step.name}\u0000${step.count}`;
		const current = failures.get(key) ?? {
			name: step.name,
			count: step.count,
			failures: 0,
		};
		current.failures += 1;
		failures.set(key, current);
	}

	return {
		scope: {
			skillId: args.skillId ?? null,
			tediId: args.tediId ?? null,
		},
		runCount: args.runs.length,
		completedCount,
		failedCount,
		canceledCount,
		activeCount: args.runs.length - terminalCount,
		successRate: terminalCount > 0 ? matchedCount / terminalCount : null,
		completionRate: terminalCount > 0 ? completedCount / terminalCount : null,
		expectedOutcomes: {
			evaluatedCount: terminalCount,
			matchedCount,
			unexpectedCount: terminalCount - matchedCount,
			expectedCompletedCount: expectedOutcomeRows.filter(
				(row) => row.expected === "completed",
			).length,
			expectedFailedCount: expectedOutcomeRows.filter(
				(row) => row.expected === "failed",
			).length,
			expectedCanceledCount: expectedOutcomeRows.filter(
				(row) => row.expected === "canceled",
			).length,
			unexpectedRuns: expectedOutcomeRows
				.filter((row) => !row.matched)
				.map(({ runId, expected, actual }) => ({ runId, expected, actual })),
		},
		averageDurationMs:
			durations.length > 0
				? durations.reduce((sum, value) => sum + value, 0) / durations.length
				: null,
		// Count durable structured attempt records directly so the
		// same step/count/attempt in another run or restart epoch is not collapsed.
		retryAttemptCount: args.steps.filter(
			(step) => step.kind === "attempt" && (step.attempt ?? 1) > 1,
		).length,
		rollbackCount: args.steps.filter((step) => step.kind === "rollback").length,
		toolCallCount: args.steps.filter((step) => step.kind === "tool_call")
			.length,
		failedSteps: [...failures.values()].sort(
			(a, b) => b.failures - a.failures || a.name.localeCompare(b.name),
		),
		warnings: args.warnings ?? [],
	};
}
