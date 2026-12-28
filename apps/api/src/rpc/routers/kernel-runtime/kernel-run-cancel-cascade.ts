import type { KernelRuntimeRun } from "@tedix/db/queries/kernel-runtime-runs";
import { withTimeout } from "@tedix/worker-kit/with-timeout";
import { requestRunAbort } from "../../../kernel/runtime-submission-bridge";
import type { BaseContext } from "../../orpc";
import {
	delegatedChildSteerRunId,
	errorMessage,
} from "../kernel/runtime-shared";
import {
	type KernelChildControlResult,
	childControlSkipped,
	kernelChildStopper,
} from "./delegation-runners";

export async function cancelDelegatedChildRuns(
	context: BaseContext,
	existingRun: KernelRuntimeRun,
	input: { organizationId: string; reason?: string },
) {
	const { organizationId, reason } = input;
	const { delegatedTediId, childConversationId } = existingRun;
	const delegatedChildRunIds = delegatedTediId
		? [existingRun.childRunId, delegatedChildSteerRunId(existingRun)].filter(
				(runId, index, runIds): runId is string =>
					Boolean(runId) && runIds.indexOf(runId) === index,
			)
		: [];
	if (!delegatedTediId || delegatedChildRunIds.length === 0) {
		return {
			delegatedChildRunIds,
			delegatedChildStops: [],
			childStop: childControlSkipped,
		};
	}

	// Persist abort intent for every child before issuing any stop RPC.
	// Recovery still sees the intent if a child stop fails or times out.
	for (const childRunId of delegatedChildRunIds) {
		await requestRunAbort(context.db, {
			runId: childRunId,
			organizationId,
			reason: reason ?? "parent home run canceled",
		});
	}
	const delegatedChildStops = await Promise.all(
		delegatedChildRunIds.map(async (childRunId) => {
			const stop = kernelChildStopper({
				context,
				organizationId,
				delegatedTediId,
				childRunId,
				childConversationId,
				reason: reason ?? undefined,
			});
			// A slow runtime can still receive the stop after the parent RPC returns.
			context.waitUntil?.(stop.catch(() => undefined));
			const result = await withTimeout(
				stop,
				3_000,
				"Delegated child stop",
			).catch((error): KernelChildControlResult => ({
				attempted: true,
				outcome: "failed",
				error: errorMessage(error),
			}));
			return { childRunId, result };
		}),
	);
	const childStopErrors = delegatedChildStops
		.map(({ childRunId, result }) =>
			result.error ? `${childRunId}: ${result.error}` : null,
		)
		.filter((error): error is string => Boolean(error));
	const childStop: KernelChildControlResult = {
		attempted: delegatedChildStops.some(({ result }) => result.attempted),
		outcome: delegatedChildStops.some(
			({ result }) => result.outcome === "failed",
		)
			? "failed"
			: "succeeded",
		...(childStopErrors.length > 0
			? { error: childStopErrors.join("; ") }
			: {}),
	};
	return { delegatedChildRunIds, delegatedChildStops, childStop };
}
