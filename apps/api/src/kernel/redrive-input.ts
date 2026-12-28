import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { KernelTurnWorkInput } from "../rpc/routers/kernel/turn-work-contracts";

/** What a turn needs to run again; `enqueueMessage` saves all of it. */
const REQUIRED_TEXT = [
	"organizationId",
	"conversationId",
	"runId",
	"userMessageId",
	"assistantMessageId",
	"content",
	"createdAt",
	"assistantAt",
	"completedAt",
] as const satisfies readonly (keyof KernelTurnWorkInput)[];

/** The turn input saved on a run row, or null when it cannot run a turn. */
export function savedRedriveInput(
	saved: unknown,
): Omit<KernelTurnWorkInput, "runRowMetadata"> | null {
	return isRedriveInput(saved) ? saved : null;
}

function isRedriveInput(
	saved: unknown,
): saved is Omit<KernelTurnWorkInput, "runRowMetadata"> {
	return (
		isRecord(saved) &&
		REQUIRED_TEXT.every((field) => typeof saved[field] === "string") &&
		isRecord(saved.runtimeMetadata)
	);
}
