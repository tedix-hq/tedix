import type { RuntimeStreamEvent } from "@tedix/api-contract/schemas/runtime-submissions";
import { describe, expect, it } from "vite-plus/test";
import { approvalRequestIdOf } from "./projection-envelope";

function approvalEvent(
	payload?: RuntimeStreamEvent["payload"],
): RuntimeStreamEvent {
	return {
		id: "evt-0",
		kind: "approval.requested",
		conversationId: "home:main",
		runId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
		createdAt: "2026-08-16T10:00:00.000Z",
		payload,
	};
}

describe("approvalRequestIdOf", () => {
	it("reads the payload, which is where the wire actually puts it", () => {
		const event = approvalEvent({ approvalRequestId: "apr-1" });
		expect(approvalRequestIdOf(event)).toBe("apr-1");
	});

	it("is null on a frame that carries no approval id anywhere", () => {
		expect(approvalRequestIdOf(approvalEvent())).toBeNull();
	});
});
