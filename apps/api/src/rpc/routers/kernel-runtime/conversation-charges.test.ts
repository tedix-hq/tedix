import { createRouterClient } from "@orpc/server";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../../orpc";

const mocks = vi.hoisted(() => ({
	access: vi.fn(),
	listRuns: vi.fn(),
	sumCharges: vi.fn(),
	sumChargesByRun: vi.fn(),
}));
vi.mock("../kernel/kernel-event-rows", async (importOriginal) => ({
	...(await importOriginal<typeof import("../kernel/kernel-event-rows")>()),
	ensureHomeConversationAccess: mocks.access,
}));
vi.mock("@tedix/db/queries/kernel-run-reads", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@tedix/db/queries/kernel-run-reads")
	>()),
	listKernelRuntimeRuns: mocks.listRuns,
}));
// These reads name an older Home chat.
vi.mock("@tedix/db/queries/kernel-conversations/reads", () => ({
	getKernelConversation: async () => ({ deletedAt: null }),
}));
vi.mock("@tedix/db/queries/billing/spending", () => ({
	sumRunCredits: mocks.sumCharges,
	sumRunCreditsByRun: mocks.sumChargesByRun,
}));
// Terminal delegated rows otherwise repair their completion message through
// the database; this file only tests what the run set reads.
vi.mock("../kernel/run-store-reconciliation", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("../kernel/run-store-reconciliation")
	>()),
	reconcileHomeRunRowsFromChildStatus: async (
		_context: unknown,
		input: { rows: unknown[] },
	) => input.rows,
}));

import { kernelRuntimeContractRouter } from "../kernel-runtime";

const ORG_ID = "org-fictional";

/** Tedix's own Workers, unless the caller says otherwise. */
function client(caller: Partial<BaseContext> = {}) {
	const context = {
		apiKey: {
			id: "api-key-1",
			name: "test",
			organizationId: ORG_ID,
			scopes: ["*"],
		},
		authType: "service-binding",
		tediScopes: ["*"],
		db: {},
		env: { ENVIRONMENT: "test" },
		headers: new Headers(),
		organizationId: ORG_ID,
		rateLimiter: { limit: vi.fn(async () => ({ success: true })) },
		url: new URL("https://api.tedix.test/rpc/kernel-runtime"),
		waitUntil: () => {},
		...caller,
	} as unknown as BaseContext;
	return createRouterClient(kernelRuntimeContractRouter, { context });
}

const run = (id: string, childRunId: string | null = null) => ({
	id,
	childRunId,
});

/** A finished delegated Home run row, as listKernelRuntimeRuns returns it. */
const delegatedRow = (id: string, childRunId: string | null) => ({
	id,
	organizationId: ORG_ID,
	conversationId: "home:fictional",
	status: "completed",
	inputMessageId: `${id}:user`,
	outputMessageId: `${id}:assistant`,
	delegatedTediId: childRunId ? "tedi-fictional" : null,
	childRunId,
	childConversationId: null,
	progressValue: 100,
	progressLabel: "Complete",
	progressDetail: null,
	latestEventKind: null,
	latestEventAt: null,
	preview: null,
	runtimeBackend: "custom",
	runtimeExternalId: null,
	runtimeExternalUrl: null,
	runtimeMetadata: null,
	metadata: null,
	startedAt: "2026-10-25T10:00:00.000Z",
	completedAt: "2026-10-25T10:08:03.000Z",
	createdAt: "2026-10-25T10:00:00.000Z",
	updatedAt: "2026-10-25T10:08:03.000Z",
	outputRevisionId: null,
});

beforeEach(() => {
	vi.clearAllMocks();
	mocks.access.mockResolvedValue(undefined);
	mocks.sumCharges.mockResolvedValue({ credits: 12, chargeCount: 3 });
	mocks.sumChargesByRun.mockResolvedValue(new Map());
});

describe("readRunSet settled delegated charges", () => {
	it("attaches each delegated run's own credits by its child run", async () => {
		mocks.listRuns.mockResolvedValueOnce([
			delegatedRow("run-1", "tedi:child-1"),
			delegatedRow("run-2", "tedi:child-2"),
			delegatedRow("run-3", null),
		]);
		mocks.sumChargesByRun.mockResolvedValueOnce(
			new Map([["tedi:child-1", { credits: 4, chargeCount: 2 }]]),
		);
		const result = await client().readRunSet({
			conversationId: "home:fictional",
		});
		expect(mocks.sumChargesByRun.mock.calls[0]![1]).toEqual({
			organizationId: ORG_ID,
			runIds: ["tedi:child-1", "tedi:child-2"],
		});
		expect(result.runSet.runs.map((run) => run.settledCharge)).toEqual([
			{ credits: 4, chargeCount: 2 },
			undefined,
			undefined,
		]);
	});

	it("gives no reader a run's cost, not even an owner or a granted agent", async () => {
		for (const caller of [
			{ authType: "user", user: { sub: "owner" }, userRole: "owner" },
			{ authType: "apikey" },
			{ tediId: "tedi-fictional" },
			{ externalAgentPrincipalId: "agent-fictional" },
		] as Partial<BaseContext>[]) {
			mocks.listRuns.mockResolvedValueOnce([
				{
					...delegatedRow("run-1", "tedi:child"),
					metadata: { usage: { totalTokens: 9, costUsd: 98765 } },
				},
			]);
			mocks.sumChargesByRun.mockResolvedValueOnce(
				new Map([["tedi:child", { credits: 98765, chargeCount: 1 }]]),
			);
			const { runSet } = await client(caller).readRunSet({
				conversationId: "home:fictional",
			});
			expect(runSet.runs).toMatchObject([{ id: "run-1", status: "completed" }]);
			expect(JSON.stringify(runSet)).not.toContain("98765");
		}
	});

	it("skips the charge read without delegations and survives a failed one", async () => {
		mocks.listRuns.mockResolvedValueOnce([delegatedRow("run-1", null)]);
		await client().readRunSet({ conversationId: "home:fictional" });
		expect(mocks.sumChargesByRun).not.toHaveBeenCalled();

		mocks.listRuns.mockResolvedValueOnce([delegatedRow("run-2", "tedi:c")]);
		mocks.sumChargesByRun.mockRejectedValueOnce(new Error("D1 busy"));
		const result = await client().readRunSet({
			conversationId: "home:fictional",
		});
		expect(result.runSet.runs).toHaveLength(1);
		expect(result.runSet.runs[0]).not.toHaveProperty("settledCharge");
	});

	it("returns the durable page when billing stalls and omits billing from live polling", async () => {
		vi.useFakeTimers();
		try {
			mocks.listRuns.mockResolvedValueOnce([delegatedRow("run-2", "tedi:c")]);
			mocks.sumChargesByRun.mockImplementationOnce(() => new Promise(() => {}));
			const read = client().readRunSet({
				conversationId: "home:fictional",
				limit: 1,
				offset: 1,
				summary: true,
			});
			await vi.advanceTimersByTimeAsync(2_000);
			const { runSet } = await read;
			expect(mocks.listRuns.mock.calls[0]![1]).toMatchObject({
				limit: 1,
				offset: 1,
			});
			expect(runSet.readStatus).toBe("partial");
			expect(runSet.runs).toMatchObject([{ id: "run-2", status: "completed" }]);
			expect(runSet.runs[0]).not.toHaveProperty("settledCharge");

			mocks.listRuns.mockResolvedValueOnce([delegatedRow("run-2", "tedi:c")]);
			const live = await client().readRunSet({
				conversationId: "home:fictional",
				summary: true,
				includeSettledCharges: false,
			});
			expect(live.runSet.runs[0]?.id).toBe("run-2");
			expect(live.runSet.readStatus).toBeUndefined();
			expect(mocks.sumChargesByRun).toHaveBeenCalledTimes(1);
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("readConversationCharges", () => {
	it("includes delegated credits across pages but counts only conversation runs", async () => {
		const firstPage = Array.from({ length: 100 }, (_, i) => run(`run-${i}`));
		mocks.listRuns
			.mockResolvedValueOnce(firstPage)
			.mockResolvedValueOnce([run("run-100", "tedi:child")]);
		const result = await client().readConversationCharges({
			conversationId: "home:fictional",
		});
		expect(result).toEqual({
			credits: 12,
			chargeCount: 3,
			runCount: 101,
		});
		expect(mocks.access.mock.calls[0]![1]).toEqual({
			conversationId: "home:fictional",
			organizationId: ORG_ID,
			required: "read",
		});
		const scope = { organizationId: ORG_ID, conversationId: "home:fictional" };
		expect(mocks.listRuns.mock.calls.map(([, query]) => query)).toMatchObject([
			{ ...scope, offset: 0 },
			{ ...scope, offset: firstPage.length },
		]);
		const charges = mocks.sumCharges.mock.calls[0]![1];
		expect(charges.organizationId).toBe(ORG_ID);
		expect(charges.runIds).toEqual(
			expect.arrayContaining([
				...firstPage.map(({ id }) => id),
				"run-100",
				"tedi:child",
			]),
		);
		expect(charges.runIds).toHaveLength(102);
	});

	it("refuses a conversation the caller may not read", async () => {
		mocks.access.mockRejectedValue(new Error("conversation not accessible"));
		await expect(
			client().readConversationCharges({ conversationId: "home:other" }),
		).rejects.toThrow();
		expect(mocks.listRuns).not.toHaveBeenCalled();
		expect(mocks.sumCharges).not.toHaveBeenCalled();
	});
});
