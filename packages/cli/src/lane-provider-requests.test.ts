import { rmSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { CreateWorkInteractionInputSchema } from "@tedix/api-contract/schemas/work-interactions";
import { buildNativeProviderApprovalInteraction } from "./lane-provider-approval-interaction";
import { createLaneProviderRequestBridge } from "./lane-provider-requests";

const WORK_ITEM_ID = "11111111-1111-4111-8111-111111111111";
const ATTEMPT_1 = "22222222-2222-4222-8222-222222222221";
const ATTEMPT_2 = "22222222-2222-4222-8222-222222222222";
const USER_ID = "user-owner-1";

const tempDirs: string[] = [];
afterEach(() => {
	while (tempDirs.length) {
		rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

describe("lane native provider approval bridge", () => {
	it("keeps the raw provider command out of the reason so the approval card is created", () => {
		const summary = 'tedix work comment abc "x"';
		const payload = buildNativeProviderApprovalInteraction({
			workItemId: WORK_ITEM_ID,
			attemptId: ATTEMPT_1,
			provider: "codex",
			providerRequestId: "rpc-1",
			callbackToken: crypto.randomUUID(),
			method: "item/commandExecution/requestApproval",
			summary,
			targetUserId: USER_ID,
			expiresAt: "2026-12-16T12:00:00.000Z",
		});
		expect(payload.reason).not.toContain(summary);
		expect(payload.prompt).toContain(summary);
		expect(payload.metadata.decisionDeck.proposal).toContain(summary);
		expect(CreateWorkInteractionInputSchema.safeParse(payload).success).toBe(
			true,
		);
	});

	it("fails closed when the live provider callback is missing or disconnected", async () => {
		const bridge = createLaneProviderRequestBridge({
			workItemId: WORK_ITEM_ID,
			attemptId: ATTEMPT_1,
			provider: "codex",
			targetUserId: USER_ID,
			createInteraction: async () => ({
				id: "33333333-3333-4333-8333-333333333332",
				version: 1,
			}),
		});

		// Unknown request id -> missing_callback.
		expect(
			bridge.deliver({
				attemptId: ATTEMPT_1,
				providerRequestId: "missing-rpc",
				callbackToken: crypto.randomUUID(),
				responseId: "resp-missing",
				decision: "approve",
			}),
		).toEqual({ status: "missing_callback" });

		// Disconnected live callback (respond returns false) -> missing_callback.
		const respond = vi.fn(() => false);
		const registered = await bridge.register({
			providerRequestId: "rpc-closed",
			method: "item/fileChange/requestApproval",
			summary: "Edit src/a.ts",
			respond,
			abort: vi.fn(),
		});
		if (registered.status !== "pending") throw new Error("expected pending");

		// Wrong callbackToken -> missing_callback and original callback untouched.
		expect(
			bridge.deliver({
				attemptId: ATTEMPT_1,
				providerRequestId: "rpc-closed",
				callbackToken: crypto.randomUUID(),
				responseId: "resp-wrong-token",
				decision: "approve",
			}),
		).toEqual({ status: "missing_callback" });
		expect(respond).not.toHaveBeenCalled();

		// Correct token, but live transport closed -> fails closed with missing_callback.
		expect(
			bridge.deliver({
				attemptId: ATTEMPT_1,
				providerRequestId: "rpc-closed",
				callbackToken: registered.callbackToken,
				responseId: "resp-closed",
				decision: "approve",
			}),
		).toEqual({ status: "missing_callback" });
		expect(respond).toHaveBeenCalledTimes(1);
	});

	it("expires stale requests and rejects replaced Attempts", async () => {
		let now = Date.parse("2026-11-29T12:00:00.000Z");
		const cancelled: Array<{ id: string; reason: string }> = [];
		const bridge = createLaneProviderRequestBridge({
			workItemId: WORK_ITEM_ID,
			attemptId: ATTEMPT_1,
			provider: "codex",
			targetUserId: USER_ID,
			now: () => now,
			createInteraction: async () => ({
				id: crypto.randomUUID(),
				version: 1,
			}),
			cancelInteraction: async (id, _version, reason) => {
				cancelled.push({ id, reason });
			},
		});

		const respondExpired = vi.fn(() => true);
		const abortExpired = vi.fn();
		const req1 = await bridge.register({
			providerRequestId: "rpc-expiring",
			method: "item/commandExecution/requestApproval",
			summary: "git status",
			ttlMs: 30_000,
			respond: respondExpired,
			abort: abortExpired,
		});
		if (req1.status !== "pending") throw new Error("expected pending");

		// Advance clock past expiry -> delivery is rejected and callback aborted.
		now += 31_000;
		expect(
			bridge.deliver({
				attemptId: ATTEMPT_1,
				providerRequestId: "rpc-expiring",
				callbackToken: req1.callbackToken,
				responseId: "resp-late",
				decision: "approve",
			}),
		).toEqual({ status: "expired" });
		expect(respondExpired).not.toHaveBeenCalled();
		expect(abortExpired).toHaveBeenCalledTimes(1);
		expect(cancelled).toHaveLength(1);

		// Register a second request, then replace the Attempt.
		const respondReplaced = vi.fn(() => true);
		const abortReplaced = vi.fn();
		const req2 = await bridge.register({
			providerRequestId: "rpc-replaced",
			method: "item/commandExecution/requestApproval",
			summary: "bun test",
			ttlMs: 60_000,
			respond: respondReplaced,
			abort: abortReplaced,
		});
		if (req2.status !== "pending") throw new Error("expected pending");

		// Delivery referencing a different Attempt is rejected immediately.
		expect(
			bridge.deliver({
				attemptId: ATTEMPT_2,
				providerRequestId: "rpc-replaced",
				callbackToken: req2.callbackToken,
				responseId: "resp-wrong-attempt",
				decision: "approve",
			}),
		).toEqual({ status: "rejected_replaced_attempt" });

		// Replacing the Attempt closes the bridge, aborts pending callbacks, and cancels open cards.
		bridge.close("attempt_replaced");
		expect(abortReplaced).toHaveBeenCalledTimes(1);
		expect(respondReplaced).not.toHaveBeenCalled();
		expect(cancelled).toHaveLength(2);
		expect(
			bridge.deliver({
				attemptId: ATTEMPT_1,
				providerRequestId: "rpc-replaced",
				callbackToken: req2.callbackToken,
				responseId: "resp-after-replace",
				decision: "approve",
			}),
		).toEqual({ status: "rejected_replaced_attempt" });
	});
});
