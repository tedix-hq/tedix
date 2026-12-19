import type { EnqueueHomeMessageOutput } from "@tedix/api-contract/schemas/kernel-runtime";
import type {
	CapnConversationStub,
	CapnEnqueueInput,
	CapnRespondApprovalParams,
} from "@/capnweb/contract";
import {
	CapnNotConnectedError,
	CapnOutcomeUnknownError,
} from "@/lib/capn-socket";

export type CapnChatActions = {
	enqueue(
		input: CapnEnqueueInput,
		idempotencyKey: string,
	): Promise<EnqueueHomeMessageOutput>;
	steer: CapnConversationStub["steer"];
	withdrawSteering: CapnConversationStub["withdrawSteering"];
	cancel(runId: string): Promise<unknown>;
	respondApproval(params: CapnRespondApprovalParams): Promise<unknown>;
};

export function createCapnChatActions(
	getConversation: () => CapnConversationStub | null,
	getEpoch: () => number,
	isCurrent: (epoch: number) => boolean,
): CapnChatActions {
	const requireConversation = () => {
		const conversation = getConversation();
		if (conversation === null) throw new CapnNotConnectedError();
		return conversation;
	};
	return {
		async enqueue(input, idempotencyKey) {
			const target = requireConversation();
			const epoch = getEpoch();
			try {
				return await target.enqueue(input, idempotencyKey);
			} catch (error) {
				// Give a same-tick onRpcBroken a chance to invalidate the epoch
				// before classifying a transport death racing the RPC rejection.
				await Promise.resolve();
				if (!isCurrent(epoch)) {
					throw new CapnOutcomeUnknownError(idempotencyKey, error);
				}
				throw error;
			}
		},
		steer: (input) => requireConversation().steer(input),
		withdrawSteering: (runId) => requireConversation().withdrawSteering(runId),
		async cancel(runId) {
			// Idempotent canonical verb: a connection-death rejection is safe to retry.
			return requireConversation().cancel(runId);
		},
		async respondApproval(params) {
			// Idempotent server-side: the approval latch resolves exactly once.
			return requireConversation().respondApproval(params);
		},
	};
}
