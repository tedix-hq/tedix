import type { BaseContext } from "../../context";
import type { EnqueueHomeMessageOutput } from "@tedix/api-contract/schemas/kernel-runtime";
import type { ParsedHomeMessageInput } from "./message-input-checks";
import {
	type MessageRunPreparation,
	admitMessageRun,
} from "./message-run-admission";
import { persistMessageRunStart } from "./message-run-start";
import {
	dispatchMessageDelegate,
	dispatchMessageWorkstation,
} from "./message-run-dispatch";
import { dispatchMessageKernelTurn } from "./message-run-kernel-dispatch";
import { settleMessageRunReply } from "./message-run-reply";

export async function persistAndDispatchMessageRun(
	context: BaseContext,
	input: ParsedHomeMessageInput,
	preparation: MessageRunPreparation,
): Promise<EnqueueHomeMessageOutput> {
	const { scope, governance } = preparation;
	// Read the budgets before admission, as on the original enqueue path.
	const { promptTokenBudget, rankingBudgetMs } = preparation.message.metadata;
	await admitMessageRun(context, scope);
	preparation.markStep("admittedMs");
	const { existingReply, runRowMetadata } = await persistMessageRunStart(
		context,
		input,
		preparation,
		{ promptTokenBudget, rankingBudgetMs },
	);
	preparation.markStep("runStartedMs");
	if (existingReply) return existingReply;

	const workstationDispatch = dispatchMessageWorkstation(
		context,
		input,
		preparation,
		runRowMetadata,
	);
	if (workstationDispatch) await workstationDispatch;
	preparation.markStep("workstationMs");
	if (governance.kernelEligible) {
		return dispatchMessageKernelTurn(
			context,
			input,
			preparation,
			runRowMetadata,
		);
	}
	const delegatedRun = await dispatchMessageDelegate(
		context,
		input,
		preparation,
	);
	preparation.markStep("handedOverMs");
	return settleMessageRunReply(context, input, preparation, delegatedRun);
}
