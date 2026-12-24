import type {
	TaskContractTerms,
	TaskReturnedValueSchema,
} from "@tedix/api-contract/schemas/task-contract-terms";
import {
	hasAdoptedEmptyTaskBudget,
	validateTaskOutput,
} from "@tedix/api-contract/utils/task-contract-terms";
import type * as z from "zod";
import { attemptEnvironmentFailure } from "./lane-dispatch-attempts";
import type { DispatchItem } from "./lane-dispatch-projection";
import { taskBudgetTokens } from "./lane-limits";
import {
	type Receipt,
	receiptCostMicros,
	type WorkAttempt,
} from "./lane-receipts";
import type { LaneResultDeclaration } from "./lane-result-schema";
import type { SettlementHost } from "./runner-settlement-host";

/** The contract Tedix checks before this Work can settle as succeeded. */
export function governingTaskContract(
	item: Pick<DispatchItem, "acceptanceContract" | "metadata">,
): TaskContractTerms | undefined {
	const contract = item.acceptanceContract?.taskContract;
	return contract && !hasAdoptedEmptyTaskBudget(contract.budget, item.metadata)
		? contract
		: undefined;
}

/** Tells the agent which output its result must carry. */
export function taskOutputInstruction(
	contract: TaskContractTerms,
	schemaResult: boolean,
): string {
	const { properties, required } = contract.returnFormat;
	const fields = Object.entries(properties)
		.map(
			([name, { type }]) =>
				`${JSON.stringify(name)} (${type}, ${required.includes(name) ? "required" : "optional"})`,
		)
		.join(", ");
	const checks = contract.successCriterion
		.map(
			({ path, equals }) =>
				`${path.length ? path.map((key) => JSON.stringify(key)).join(" > ") : "the whole output"} equals ${JSON.stringify(equals)}`,
		)
		.join("; ");
	return `This Work has a task contract, so a completed or already_satisfied result needs one more field, "taskOutput": ${schemaResult ? "a string that contains one JSON object" : "one JSON object, with the whole result line under 6,000 characters"}. Its fields are ${fields || "none"}; add no others. Tedix accepts the result only when ${checks}. Fill in only what is true. If a check does not hold, do not write its value: return outcome=incomplete with what remains. The runner adds the measured token use, cost and errors.`;
}

const claimsAcceptedOutcome = (result: LaneResultDeclaration) =>
	result.outcome === "completed" || result.outcome === "already_satisfied";

/** Why Tedix would refuse this result's output, while the agent can still fix it. */
export function taskOutputProblem(
	contract: TaskContractTerms | undefined,
	result: LaneResultDeclaration,
): string | undefined {
	if (!contract || !claimsAcceptedOutcome(result)) return;
	const output = "taskOutput" in result ? result.taskOutput : undefined;
	if (output === undefined)
		return 'The result has no "taskOutput", which this Work\'s task contract requires.';
	try {
		validateTaskOutput(contract, output);
	} catch (error) {
		return `The "taskOutput" does not meet this Work's task contract: ${error instanceof Error ? error.message : String(error)}.`;
	}
}

/**
 * The agent's declared output with what the runner measured for this Attempt.
 * Tedix checks it against the admitted contract. Nothing is filled in for a
 * missing output or measurement; `unmeasured` says what could not be read.
 */
export async function readTaskResult(
	host: SettlementHost,
	receipt: Receipt,
): Promise<{
	taskResult?: z.infer<typeof TaskReturnedValueSchema>;
	unmeasured?: string;
}> {
	const result = receipt.laneResult;
	if (
		receipt.outcome !== "succeeded" ||
		!result ||
		!("taskOutput" in result) ||
		result.taskOutput === undefined
	)
		return {};
	const usage = receipt.telemetry?.usage ?? receipt.runnerSample?.usage;
	if (!usage)
		return {
			unmeasured: "The runner could not measure this run's token use.",
		};
	const costMicros = receiptCostMicros(receipt);
	const costUsd =
		costMicros === undefined ? receipt.estimatedCostUsd : costMicros / 1e6;
	if (costUsd === undefined)
		return { unmeasured: "The runner could not measure this run's cost." };
	const history = await host.call<{ data: WorkAttempt[] }>(
		["work", "attempts", receipt.itemId, "--input", '{"limit":100}'],
		receipt.session,
		receipt.executorKey,
	);
	return {
		taskResult: {
			output: result.taskOutput,
			usage: { tokens: taskBudgetTokens(usage), costUsd },
			// The default allowance is the Attempt limit less one, so an error is
			// an earlier Attempt on this Work version that its agent failed.
			errors: history.data.filter(
				(attempt) =>
					attempt.id !== receipt.attemptId &&
					attempt.outcome === "failed" &&
					attempt.metadata?.dispatchVersion === receipt.version &&
					attempt.metadata?.failureSource === "agent" &&
					!attemptEnvironmentFailure(attempt),
			).length,
		},
	};
}
