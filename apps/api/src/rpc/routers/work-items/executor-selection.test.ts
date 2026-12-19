import { workExecutorReference } from "@tedix/api-contract/schemas/work-execution";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../../orpc";
const mocks = vi.hoisted(() => ({
	access: vi.fn(),
	actor: vi.fn(),
	update: vi.fn(),
	project: vi.fn(),
}));
vi.mock("@tedix/db/queries/projects/crud", async (original) => ({
	...(await original<typeof import("@tedix/db/queries/projects/crud")>()),
	getProjectByIdForOrganization: mocks.project,
}));
vi.mock("@tedix/db/queries/work-items/events", async (original) => ({
	...(await original<typeof import("@tedix/db/queries/work-items/events")>()),
	listWorkItemVersionChanges: async () => ({ changes: [], truncated: false }),
}));
vi.mock("./access-guards", async (original) => ({
	...(await original<typeof import("./access-guards")>()),
	assertWorkItemAccess: mocks.access,
}));
vi.mock("./steward-policy", async (original) => ({
	...(await original<typeof import("./steward-policy")>()),
	workItemStewardActor: mocks.actor,
}));
vi.mock(
	"@tedix/db/queries/work-items/work-item-specification",
	async (original) => ({
		...(await original<
			typeof import("@tedix/db/queries/work-items/work-item-specification")
		>()),
		updateWorkItemSpecification: mocks.update,
	}),
);
import { updateSpecificationProcedure } from "./work-item-update-specification";
const item = {
	id: "11111111-1111-4111-8111-111111111111",
	orgId: "org-acme",
	version: 2,
};
function select(
	expectedWorkItemVersion = 2,
	executor: "codex" | "human" = "codex",
	steward: { stewardType?: "tedi" | null; stewardId?: string | null } = {},
) {
	return updateSpecificationProcedure["~orpc"].handler!({
		input: {
			id: item.id,
			executorReference: workExecutorReference(executor),
			expectedWorkItemVersion,
			...steward,
		},
		context: { db: {} } as BaseContext,
		path: ["workItems", "updateSpecification"],
		procedure: updateSpecificationProcedure,
		signal: undefined,
		lastEventId: undefined,
	});
}
beforeEach(() => {
	vi.resetAllMocks();
	mocks.access.mockResolvedValue(item);
	mocks.update.mockResolvedValue(item);
});
it("keeps executor reassignment owner/admin controlled", async () => {
	mocks.actor.mockResolvedValue({ type: "external_agent", id: "local-acme" });
	await expect(select()).rejects.toThrow("owner/admin controlled");
	expect(mocks.update).not.toHaveBeenCalled();
});
it("passes an owner selection through the current Work version fence", async () => {
	mocks.actor.mockResolvedValue({ type: "user", id: "acme-owner" });
	await select();
	expect(mocks.update).toHaveBeenCalledWith(
		{},
		expect.objectContaining({
			orgId: "org-acme",
			executorReference: { type: "external_agent", id: "codex" },
			expectedWorkItemVersion: 2,
		}),
	);
	await expect(select(1)).rejects.toMatchObject({
		code: "CONFLICT",
		data: { expectedWorkItemVersion: 1, currentWorkItemVersion: item.version },
	});
	expect(mocks.update).toHaveBeenCalledTimes(1);
});

it("lets a verified tedi steward assign an executor without changing reserved fields", async () => {
	mocks.actor.mockResolvedValue({ type: "tedi", id: "example-steward" });
	await select();
	await select(2, "human");
	expect(mocks.update).toHaveBeenCalledWith(
		{},
		expect.objectContaining({
			executorReference: { type: "human", id: "human" },
			expectedWorkItemVersion: 2,
		}),
	);
});

it("preserves an existing steward when an owner selects a code executor", async () => {
	mocks.actor.mockResolvedValue({ type: "user", id: "acme-owner" });
	mocks.access.mockResolvedValue({
		...item,
		projectId: "example-project",
		stewardType: "tedi",
		stewardId: "existing-steward",
	});
	await select();
	expect(mocks.project).toHaveBeenCalledWith({}, "org-acme", "example-project");
	expect(mocks.update).toHaveBeenCalledWith(
		{},
		expect.objectContaining({ stewardId: undefined }),
	);
});

it("preserves an owner's explicit removal of stewardship", async () => {
	mocks.actor.mockResolvedValue({ type: "user", id: "acme-owner" });
	mocks.access.mockResolvedValue({
		...item,
		projectId: "example-project",
		stewardType: "tedi",
		stewardId: "existing-steward",
	});
	await select(2, "codex", { stewardType: null, stewardId: null });
	expect(mocks.project).toHaveBeenCalledWith({}, "org-acme", "example-project");
	expect(mocks.update).toHaveBeenCalledWith(
		{},
		expect.objectContaining({ stewardType: null, stewardId: null }),
	);
});

it("lets an admitted tedi steward publish a selection without granting an executor", async () => {
	mocks.actor.mockResolvedValue({ type: "tedi", id: "acme-lead" });
	await updateSpecificationProcedure["~orpc"].handler!({
		input: {
			id: item.id,
			expectedWorkItemVersion: 2,
			laneDispatch: { state: "ready", score: 80 },
		},
		context: { db: {} } as BaseContext,
		path: ["workItems", "updateSpecification"],
		procedure: updateSpecificationProcedure,
		signal: undefined,
		lastEventId: undefined,
	});
	expect(mocks.update).toHaveBeenCalledWith(
		{},
		expect.objectContaining({
			executorReference: undefined,
			laneDispatch: { state: "ready", score: 80 },
		}),
	);
	expect(mocks.project).not.toHaveBeenCalled();
});

it.each([
	["an external agent", { type: "external_agent", id: "local-acme" }],
	["a tedi steward", { type: "tedi", id: "example-steward" }],
])(
	"keeps a pure purpose repair owner/admin controlled for %s",
	async (_label, actor) => {
		mocks.actor.mockResolvedValue(actor);
		mocks.access.mockResolvedValue({
			...item,
			workClass: "maintenance",
			objectiveId: null,
			purposeExceptionExpiresAt: "2026-10-01T00:00:00.000Z",
		});
		for (const input of [
			{ workClass: "maintenance" as const },
			{ purposeExceptionExpiresAt: "2026-11-20T00:00:00.000Z" },
			{
				workClass: "maintenance" as const,
				purposeExceptionExpiresAt: "2026-11-20T00:00:00.000Z",
			},
		]) {
			await expect(
				updateSpecificationProcedure["~orpc"].handler!({
					input: { id: item.id, expectedWorkItemVersion: 2, ...input },
					context: { db: {} } as BaseContext,
					path: ["workItems", "updateSpecification"],
					procedure: updateSpecificationProcedure,
					signal: undefined,
					lastEventId: undefined,
				}),
			).rejects.toThrow("owner/admin controlled");
		}
		expect(mocks.update).not.toHaveBeenCalled();
	},
);
