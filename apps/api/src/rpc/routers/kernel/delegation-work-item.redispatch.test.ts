import { describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../../orpc";
import {
	createDelegationWorkItem,
	findForeignActiveAttempt,
} from "./delegation-work-item";

const mocks = vi.hoisted(() => ({
	getWorkItemBySourceIntentId: vi.fn(),
	listWorkItemAttempts: vi.fn(),
	startWorkItemAttempt: vi.fn(),
	admitWorkAttempt: vi.fn(),
}));

vi.mock(
	"@tedix/db/queries/work-items/work-item-reads",
	async (importOriginal) => ({
		...(await importOriginal<
			typeof import("@tedix/db/queries/work-items/work-item-reads")
		>()),
		getWorkItemBySourceIntentId: mocks.getWorkItemBySourceIntentId,
	}),
);
vi.mock(
	"@tedix/db/queries/work-items/attempt-reads",
	async (importOriginal) => ({
		...(await importOriginal<
			typeof import("@tedix/db/queries/work-items/attempt-reads")
		>()),
		listWorkItemAttempts: mocks.listWorkItemAttempts,
	}),
);
vi.mock("@tedix/db/queries/work-items/attempts", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@tedix/db/queries/work-items/attempts")
	>()),
	startWorkItemAttempt: mocks.startWorkItemAttempt,
}));
vi.mock("../work-items/attempt-admission", async (importOriginal) => ({
	...(await importOriginal<typeof import("../work-items/attempt-admission")>()),
	admitWorkAttempt: mocks.admitWorkAttempt,
}));

const NOW = "2026-10-22T11:06:50.000Z";
const CHILD_RUN_ID = "tedi-cfo:mcp:home-run_workstation_tedi-cfo";
const existing = {
	id: "work-1",
	orgId: "org-1",
	accountableOwnerType: "tedi",
	accountableOwnerId: "tedi-cfo",
	version: 3,
	admissionSpecRevision: "rev-1",
	metadata: {},
};

function attempt(overrides: Record<string, unknown>) {
	return {
		id: "attempt-1",
		workItemId: "work-1",
		runtimeState: "running",
		executorType: "tedi",
		executorId: "tedi-cfo",
		runId: CHILD_RUN_ID,
		expiresAt: "2026-10-22T11:08:22.000Z",
		...overrides,
	};
}

async function redispatch() {
	return createDelegationWorkItem({ db: {} } as unknown as BaseContext, {
		assigneeTediId: "tedi-cfo",
		childRunId: CHILD_RUN_ID,
		content: "Draft the invoice",
		conversationId: "home:os:conv",
		createdAt: NOW,
		executionRequirement: {
			surface: "workstation",
			requiredCapabilities: [],
			fallbackSurface: null,
			prohibitedSurfaces: [],
			satisfiable: true,
			reason: "test",
		},
		homeRunId: "home-run",
		organizationId: "org-1",
	});
}

describe("createDelegationWorkItem re-dispatch of the same child run", () => {
	it("reuses the Attempt the interrupted approval already admitted", async () => {
		mocks.getWorkItemBySourceIntentId.mockResolvedValue(existing);
		mocks.listWorkItemAttempts.mockResolvedValue({
			data: [attempt({})],
			nextCursor: null,
		});
		await expect(redispatch()).resolves.toBe("work-1");
		expect(mocks.admitWorkAttempt).not.toHaveBeenCalled();
		expect(mocks.startWorkItemAttempt).not.toHaveBeenCalled();
	});

	it.each([
		["another run", { runId: "tedi-cfo:mcp:other-run" }],
		["another executor", { executorId: "tedi-cto" }],
		["a settled attempt", { runtimeState: "failed" }],
		["a lapsed lease", { expiresAt: "2026-10-22T11:06:49.000Z" }],
		["a legacy null-expiry row", { expiresAt: null }],
	])("admits anew when the active attempt belongs to %s", async (_, row) => {
		mocks.getWorkItemBySourceIntentId.mockResolvedValue(existing);
		mocks.listWorkItemAttempts.mockResolvedValue({
			data: [attempt(row)],
			nextCursor: null,
		});
		mocks.admitWorkAttempt.mockResolvedValue({
			id: "admission-2",
			expiresAt: "2026-10-22T11:11:50.000Z",
		});
		mocks.startWorkItemAttempt.mockResolvedValue({});
		await expect(redispatch()).resolves.toBe("work-1");
		expect(mocks.admitWorkAttempt).toHaveBeenCalledTimes(1);
		expect(mocks.startWorkItemAttempt).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				admissionId: "admission-2",
				priceRunnerSample: expect.any(Function),
			}),
		);
	});
});

describe("findForeignActiveAttempt before approving onto held Work", () => {
	it.each([
		[
			"another executor",
			{ executorType: "external_agent", executorId: "devin" },
			"attempt-1",
		],
		[
			"the same tedi through a different Home run",
			{ metadata: { homeRunId: "other-run" } },
			"attempt-1",
		],
		[
			"a re-dispatch of this Home delegation",
			{ metadata: { homeRunId: "home-run" } },
			null,
		],
		[
			"an expired lease",
			{ executorType: "external_agent", expiresAt: "2026-10-22T11:00:00.000Z" },
			null,
		],
	])("treats %s correctly", async (_label, overrides, expected) => {
		mocks.listWorkItemAttempts.mockResolvedValueOnce({
			data: [attempt(overrides)],
			nextCursor: null,
		});
		const found = await findForeignActiveAttempt(
			{ db: {} } as unknown as BaseContext,
			{
				assigneeTediId: "tedi-cfo",
				homeRunId: "home-run",
				now: NOW,
				organizationId: "org-1",
				workItemId: "work-1",
			},
		);
		expect(found?.id ?? null).toBe(expected);
	});
});
