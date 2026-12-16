import { createRouterClient } from "@orpc/server";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { userContext } from "../../test-context";

const admit = vi.hoisted(() => vi.fn());
vi.mock("@tedix/db/queries/runtime-submissions/admission", () => ({
	admitSubmission: admit,
}));
vi.mock("./message-input-checks", () => ({
	checkMessageInput: vi.fn(async () => ({
		organizationId: "org-1",
		conversationId: "home:test",
		runId: "run-1",
	})),
	prepareMessageInput: vi.fn(async () => {
		throw new Error("claim must fail before the message is prepared");
	}),
}));
vi.mock("./message-target-routing", () => ({
	resolveMessageTargetRouting: vi.fn(async () => ({})),
}));
vi.mock("./message-governance", () => ({
	readMessageGovernance: vi.fn(() => ({})),
	applyMessageGovernance: vi.fn(),
}));

import { enqueueMessageRoute } from "./message-enqueue";

const client = createRouterClient(enqueueMessageRoute, {
	context: userContext({
		organizationId: "org-1",
		permissions: ["home:use", "os:run"],
	}),
});

const send = () =>
	client({
		conversationId: "home:test",
		content: "hello",
		idempotencyKey: "key-1",
		executionPolicy: "normal",
	});

describe("enqueueMessage execution policy claim", () => {
	beforeEach(() => {
		admit.mockReset();
	});

	it("returns CONFLICT when the key is bound to a different execution policy", async () => {
		admit.mockResolvedValue({
			organizationId: "org-1",
			subjectKind: "kernel",
			subjectId: "kernel:org-1",
			sourceKind: "home",
			conversationId: "home:test",
			runId: "run-1",
			idempotencyKey: "key-1",
			tediId: null,
			metadata: { executionPolicy: "observe_only" },
		});
		await expect(send()).rejects.toMatchObject({ code: "CONFLICT" });
	});

	it("lets a database error from admitSubmission propagate as a non-conflict server error", async () => {
		admit.mockImplementation(async () => {
			throw new Error("D1 unavailable");
		});
		const failure = await send().catch((error: unknown) => error);

		expect((failure as Error).message).toBe("D1 unavailable");
		expect((failure as { code?: string }).code).not.toBe("CONFLICT");
	});
});
