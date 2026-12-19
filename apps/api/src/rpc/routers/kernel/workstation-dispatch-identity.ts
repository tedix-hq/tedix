import { baseErrorConstructors } from "@tedix/api-contract/errors";
import { predictAgentRunId } from "./runtime-shared";

/**
 * Mirror of runtime-shared.ts `sanitizeAgentTurnKey` — the minted child run id
 * doubles as the cognitive-runtime idempotencyKey, so each segment must be
 * colon/whitespace-free the same way isolate client request ids are.
 */
function sanitizeWorkstationRunKeySegment(value: string): string {
	const cleaned = value
		.trim()
		.replace(/^<+|>+$/g, "")
		.replace(/:/g, "_")
		.replace(/\s+/g, "_")
		.trim();
	if (!cleaned) {
		throw baseErrorConstructors.BAD_REQUEST({
			message: "Workstation child run id requires a stable home run id",
		});
	}
	return cleaned;
}

/**
 * Deterministic workstation child run id: `{homeRunId}:workstation:{tediId}` with
 * each variable segment sanitized like `predictAgentRunId` sanitizes its
 * client request id. Deterministic so an idempotent re-dispatch reuses the
 * same cognitive-runtime idempotencyKey (the enqueue pre-writes
 * `tedi_runtime_events` rows keyed on it).
 */
export function mintWorkstationChildRunId(input: {
	homeRunId: string;
	tediId: string;
}): string {
	return `${sanitizeWorkstationRunKeySegment(input.homeRunId)}:workstation:${sanitizeWorkstationRunKeySegment(input.tediId)}`;
}

/** Delivery keys are enqueue idempotency keys; Attempt authority uses the runtime ID. */
export function workstationDispatchIdentity(input: {
	homeRunId: string;
	target: { id: string };
}): { deliveryKey: string; runtimeRunId: string } {
	const deliveryKey = mintWorkstationChildRunId({
		homeRunId: input.homeRunId,
		tediId: input.target.id,
	});
	return {
		deliveryKey,
		runtimeRunId: predictAgentRunId({
			clientRequestId: deliveryKey,
			// The runtime resolves its identity from the Tedi row's primary key.
			// isolateAgentId and slug route to the DO; rebinding never changes run identity.
			tediId: input.target.id,
		}),
	};
}
