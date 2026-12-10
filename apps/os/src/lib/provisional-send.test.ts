import { expect, it } from "vite-plus/test";
import {
	emptyProvisionalSends,
	hasProvisionalSend,
	isUnknownSendOutcome,
	provisionalSendMessageId,
	reduceProvisionalSends,
} from "./provisional-send";

// The idempotency key is the run id, and the durable event id derived from it
// is inserted with onConflictDoNothing. Reusing a key whose row already landed
// makes the server discard the new message's content without any error, so the
// key must retire once its durable row appears, including after an unknown
// outcome.
it("keeps an unknown-outcome send, then retires its key once its durable row appears", () => {
	const key = "11111111-1111-4111-8111-111111111111";
	let state = reduceProvisionalSends(emptyProvisionalSends(), {
		type: "send",
		idempotencyKey: key,
		content: "first message",
		conversationId: null,
		at: "2026-08-17T00:00:00.000Z",
	});
	state = reduceProvisionalSends(state, {
		type: "unknown",
		idempotencyKey: key,
		error: "socket died",
	});
	expect(state.get(key)?.state).toBe("outcome_unknown");

	state = reduceProvisionalSends(state, {
		type: "reconcile",
		durableMessageIds: new Set([provisionalSendMessageId(key)]),
	});
	expect(hasProvisionalSend(state, key)).toBe(false);
});

it("treats a bare transport failure as an unknown outcome, not a known not-sent", () => {
	expect(isUnknownSendOutcome(new TypeError("Failed to fetch"))).toBe(true);
});
