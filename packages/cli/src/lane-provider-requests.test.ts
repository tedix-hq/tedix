import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NATIVE_PROVIDER_APPROVAL_CLASS_ID } from "@tedix/api-contract/schemas/work-attempt-steps";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { prepareLaneAgent } from "./lane-agent";
import {
	createLaneProviderRequestBridge,
	parseCodexProviderApprovalRequest,
	type ProviderApprovalInteractionPayload,
} from "./lane-provider-requests";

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
	it("surfaces a native approval under Decisions and delivers idempotently to the original live callback", async () => {
		let now = Date.parse("2026-11-29T12:00:00.000Z");
		const created: ProviderApprovalInteractionPayload[] = [];
		const interactionId = "33333333-3333-4333-8333-333333333331";
		const bridge = createLaneProviderRequestBridge({
			workItemId: WORK_ITEM_ID,
			attemptId: ATTEMPT_1,
			provider: "codex",
			targetUserId: USER_ID,
			now: () => now,
			createInteraction: async (payload) => {
				created.push(payload);
				return { id: interactionId, version: 1 };
			},
			getInteraction: async () => ({
				request: { id: interactionId, state: "resolved", version: 2 },
				responses: [
					{
						id: "resp-1",
						body: "Approve",
						metadata: { optionId: "approve" },
					},
				],
			}),
		});

		const respond = vi.fn(() => true);
		const abort = vi.fn();
		const registered = await bridge.register({
			providerRequestId: "rpc-42",
			method: "item/commandExecution/requestApproval",
			summary: "bun run test",
			ttlMs: 60_000,
			respond,
			abort,
		});
		expect(registered.status).toBe("pending");
		if (registered.status !== "pending") throw new Error("expected pending");

		expect(created).toHaveLength(1);
		expect(created[0]!.metadata.decisionDeck.kind).toBe("approval");
		expect(created[0]!.metadata.decisionDeck.classId).toBe(
			NATIVE_PROVIDER_APPROVAL_CLASS_ID,
		);
		expect(created[0]!.metadata.nativeProviderApproval).toMatchObject({
			provider: "codex",
			workItemId: WORK_ITEM_ID,
			attemptId: ATTEMPT_1,
			providerRequestId: "rpc-42",
			callbackToken: registered.callbackToken,
		});

		// Poll delivers once to the original live callback.
		const polled = await bridge.pollResponses();
		expect(polled).toEqual([{ status: "delivered", decision: "approve" }]);
		expect(respond).toHaveBeenCalledTimes(1);
		expect(respond).toHaveBeenCalledWith("approve");
		expect(abort).not.toHaveBeenCalled();

		// Duplicate send / retry returns already_delivered without invoking callback twice.
		const duplicate = bridge.deliver({
			attemptId: ATTEMPT_1,
			providerRequestId: "rpc-42",
			callbackToken: registered.callbackToken,
			interactionId,
			responseId: "resp-1",
			decision: "approve",
		});
		expect(duplicate).toEqual({
			status: "already_delivered",
			decision: "approve",
		});
		expect(respond).toHaveBeenCalledTimes(1);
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

	it("delivers an exact Decisions approval once to a live Codex app-server callback", async () => {
		const dir = mkdtempSync(join(tmpdir(), "tedix-codex-approval-"));
		tempDirs.push(dir);
		const fakeCodex = join(dir, "fake-codex");
		const threadId = "44444444-4444-4444-8444-444444444444";
		writeFileSync(
			fakeCodex,
			`#!/usr/bin/env node
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
const out = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
let approvalCount = 0;
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    out({ id: msg.id, result: {} });
  } else if (msg.method === "thread/start") {
    out({
      id: msg.id,
      result: {
        thread: { id: "${threadId}", cliVersion: "0.99.0", path: "${dir}/rollout.jsonl" },
        model: "gpt-5.4",
        modelProvider: "openai",
      },
    });
  } else if (msg.method === "turn/start") {
    out({ id: msg.id, result: { turn: { id: "turn-1" } } });
    out({ method: "turn/started", params: { threadId: "${threadId}", turn: { id: "turn-1" } } });
    out({
      id: 77,
      method: "item/commandExecution/requestApproval",
      params: { threadId: "${threadId}", turnId: "turn-1", command: ["bun", "test"] },
    });
  } else if (msg.id === 77) {
    approvalCount += 1;
    out({
      method: "item/completed",
      params: {
        threadId: "${threadId}",
        turnId: "turn-1",
        item: {
          type: "agentMessage",
          id: "final",
          text: JSON.stringify({ decision: msg.result?.decision, approvalCount }),
        },
      },
    });
    out({
      method: "turn/completed",
      params: { threadId: "${threadId}", turn: { id: "turn-1", status: "completed" } },
    });
  }
});
`,
		);
		chmodSync(fakeCodex, 0o755);

		const { agent } = await prepareLaneAgent(
			"codex",
			dir,
			fakeCodex,
			"gpt-5.4",
		);
		try {
			const interactionId = "55555555-5555-4555-8555-555555555555";
			let deliveredToken: string | undefined;
			const bridge = createLaneProviderRequestBridge({
				workItemId: WORK_ITEM_ID,
				attemptId: ATTEMPT_1,
				provider: "codex",
				targetUserId: USER_ID,
				createInteraction: async (payload) => {
					deliveredToken =
						payload.metadata.nativeProviderApproval.callbackToken;
					return { id: interactionId, version: 1 };
				},
			});

			const turnResult = await agent.turn({
				text: "Run tests",
				outputSchema: { type: "object" },
				checkpoint() {},
				onStarted() {},
				hooks: {
					env: {},
					onSpawn() {},
					onStderr() {},
					onLine() {},
					onNotification() {},
					onRequest: (request) => {
						const parsed = parseCodexProviderApprovalRequest(
							request.method,
							request.params,
						);
						if (!parsed) return false;
						void bridge
							.register({
								providerRequestId: String(request.id),
								method: request.method,
								summary: parsed.summary,
								respond: (decision) =>
									request.respond(parsed.toCodexResult(decision)),
								abort: () => {
									request.respond(parsed.toCodexResult("decline"));
								},
							})
							.then(() => {
								const first = bridge.deliver({
									attemptId: ATTEMPT_1,
									providerRequestId: String(request.id),
									callbackToken: deliveredToken!,
									interactionId,
									responseId: "resp-codex-1",
									decision: "approve",
								});
								expect(first).toEqual({
									status: "delivered",
									decision: "approve",
								});
								// Duplicate delivery must be a no-op and never send a second JSON-RPC frame.
								const duplicate = bridge.deliver({
									attemptId: ATTEMPT_1,
									providerRequestId: String(request.id),
									callbackToken: deliveredToken!,
									interactionId,
									responseId: "resp-codex-1",
									decision: "approve",
								});
								expect(duplicate).toEqual({
									status: "already_delivered",
									decision: "approve",
								});
							});
						return true;
					},
				},
			});

			expect(turnResult.event.status).toBe("completed");
			expect(JSON.parse(turnResult?.message ?? "{}")).toEqual({
				decision: "accept",
				approvalCount: 1,
			});
		} finally {
			await agent.close();
		}
	});
});
