import { beforeEach, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../../orpc";
const mocks = vi.hoisted(() => ({
	access: vi.fn(),
	owner: vi.fn(),
	capabilities: vi.fn(),
	ready: vi.fn(),
	reassign: vi.fn(),
}));
vi.mock("./policy-helpers", async (original) => ({
	...(await original<typeof import("./policy-helpers")>()),
	assertWorkItemAccess: mocks.access,
	requireOwnerAdminWorkItemAuthor: mocks.owner,
}));
vi.mock("@tedix/db/queries/work-items/readiness", () => ({
	deriveWorkItemReadiness: mocks.ready,
}));
vi.mock("@tedix/db/queries/work-items/idle-reassignment", () => ({
	idleTargetCapabilities: mocks.capabilities,
	reassignIdleWork: mocks.reassign,
}));
import { updateSpecificationProcedure } from "./factory-lifecycle";
const input = {
	id: "11111111-1111-4111-8111-111111111111",
	expectedWorkItemVersion: 3,
	executorReference: { type: "external_agent" as const, id: "opencode" },
	idleReassignment: {
		fromExecutor: "codex" as const,
		unavailableSince: "2026-11-07T21:45:00Z",
		minimumIdleMinutes: 15,
		reason: "unreachable" as const,
	},
};
const invoke = (
	value: Parameters<
		NonNullable<(typeof updateSpecificationProcedure)["~orpc"]["handler"]>
	>[0]["input"] = input,
) =>
	updateSpecificationProcedure["~orpc"].handler!({
		input: value,
		context: { db: {} } as BaseContext,
		path: [],
		procedure: updateSpecificationProcedure,
		signal: undefined,
		lastEventId: undefined,
	});
beforeEach(() => {
	vi.resetAllMocks();
	mocks.access.mockResolvedValue({
		id: input.id,
		orgId: "org-acme",
		version: 3,
		requiredCapabilities: ["live_ui"],
	});
	mocks.owner.mockResolvedValue("example-owner");
	mocks.capabilities.mockResolvedValue(["live-ui"]);
	mocks.ready.mockResolvedValue({ ready: true });
	mocks.reassign.mockResolvedValue({ id: input.id });
});
it("requires owner authority and startable Work before the atomic reassignment", async () => {
	await invoke();
	expect(mocks.owner).toHaveBeenCalled();
	expect(mocks.capabilities).toHaveBeenCalledWith(
		{},
		{
			orgId: "org-acme",
			executor: "opencode",
			required: ["live_ui"],
		},
	);
	expect(mocks.ready).toHaveBeenCalledWith(
		{},
		expect.objectContaining({
			availableCapabilities: ["live-ui"],
		}),
	);
	expect(mocks.reassign).toHaveBeenCalledWith(
		{},
		expect.objectContaining({
			orgId: "org-acme",
			expectedVersion: 3,
			executor: "opencode",
			fromExecutor: "codex",
		}),
	);
});
it("uses the stored executor name for a Clef pick from any-local", async () => {
	const routingPick = {
		executor: "t3",
		model: "provider/model",
		effort: "high",
		decider: "Clef",
		reason: "Fits a routine edit",
	} as const;
	await invoke({
		...input,
		executorReference: { type: "external_agent", id: "t3" },
		idleReassignment: {
			...input.idleReassignment,
			fromExecutor: "any-local",
			reason: "chosen",
			routingPick,
		},
	});

	expect(mocks.reassign).toHaveBeenCalledWith(
		{},
		expect.objectContaining({
			executor: "thread-host",
			fromExecutor: "any-local",
			routingPick: { ...routingPick, executor: "thread-host" },
		}),
	);
});
it("retains assignment when readiness fails", async () => {
	mocks.ready.mockResolvedValue({
		ready: false,
		reasons: [{ detail: "Missing capability live_ui" }],
	});
	await expect(invoke()).rejects.toThrow(
		"Work is not startable: Missing capability live_ui",
	);
	expect(mocks.reassign).not.toHaveBeenCalled();
});
it("denies a caller without owner/admin authority", async () => {
	mocks.owner.mockRejectedValue(new Error("owner/admin required"));
	await expect(invoke()).rejects.toThrow("owner/admin");
	expect(mocks.ready).not.toHaveBeenCalled();
	expect(mocks.reassign).not.toHaveBeenCalled();
});
it("does not combine reassignment with a specification change", async () => {
	await expect(
		invoke({ ...input, title: "Different brief" } as typeof input),
	).rejects.toThrow("without specification edits");
	expect(mocks.reassign).not.toHaveBeenCalled();
});

it.each(["human", "tedi", "team", "organization"])(
	"rejects a %s reference with a local host ID during idle reassignment",
	async (type) => {
		await expect(
			invoke({
				...input,
				executorReference: { type, id: "opencode" },
			} as typeof input),
		).rejects.toThrow("Idle reassignment requires an executor");
		expect(mocks.reassign).not.toHaveBeenCalled();
	},
);
