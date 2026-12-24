import { beforeEach, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../../orpc";
const mocks = vi.hoisted(() => ({
	access: vi.fn(),
	actor: vi.fn(),
	update: vi.fn(),
	project: vi.fn(),
	purpose: vi.fn(),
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
vi.mock("@tedix/db/queries/work-items/purpose", async (original) => ({
	...(await original<typeof import("@tedix/db/queries/work-items/purpose")>()),
	assertValidWorkItemProject: mocks.project,
	resolveWorkItemPurpose: mocks.purpose,
}));
import {
	WorkItemProjectError,
	WorkItemPurposeError,
} from "@tedix/db/queries/work-items/purpose";
import type { SpecificationUpdateInput } from "./specification-update-input";
import { updateSpecificationProcedure } from "./work-item-update-specification";

const TARGET = "22222222-2222-4222-8222-222222222222";
const item = {
	id: "11111111-1111-4111-8111-111111111111",
	orgId: "org-acme",
	version: 3,
	projectId: "33333333-3333-4333-8333-333333333333",
	workClass: "objective",
	objectiveId: "objective-a",
};
function updateSpecification(input: Omit<SpecificationUpdateInput, "id">) {
	return updateSpecificationProcedure["~orpc"].handler!({
		input: { id: item.id, ...input },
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
	mocks.actor.mockResolvedValue({ type: "user", id: "acme-owner" });
	mocks.project.mockResolvedValue({ objectiveId: "objective-b" });
});

it("lets an agent with a move grant refile Work under the destination objective", async () => {
	mocks.actor.mockResolvedValue({
		type: "external_agent",
		id: "agent",
		canMoveProject: true,
	});
	await updateSpecification({ projectId: TARGET });
	expect(mocks.project).toHaveBeenCalledWith(
		{},
		{ orgId: item.orgId, projectId: TARGET },
	);
	expect(mocks.update).toHaveBeenCalledWith(
		{},
		expect.objectContaining({
			projectId: TARGET,
			objectiveId: "objective-b",
		}),
	);
});

it("does not replace operational purpose with the destination objective", async () => {
	mocks.access.mockResolvedValue({
		...item,
		workClass: "maintenance",
		objectiveId: null,
	});
	await updateSpecification({ projectId: TARGET });
	expect(mocks.update).toHaveBeenCalledWith(
		{},
		expect.objectContaining({ projectId: TARGET, objectiveId: undefined }),
	);
});

it.each([
	[
		"a move by a tedi",
		() => mocks.actor.mockResolvedValue({ type: "tedi", id: "steward" }),
		"FORBIDDEN",
	],
	[
		"a move to a project in another organization",
		() =>
			mocks.project.mockRejectedValue(
				new WorkItemProjectError("wrong_org", "other org"),
			),
		"NOT_FOUND",
	],
	[
		"a move of objective Work to a project without an objective",
		() => mocks.project.mockResolvedValue({ objectiveId: null }),
		"BAD_REQUEST",
	],
])("rejects %s before writing", async (_label, arrange, code) => {
	arrange();
	await expect(
		updateSpecification({ projectId: TARGET }),
	).rejects.toMatchObject({
		code,
	});
	expect(mocks.update).not.toHaveBeenCalled();
});

it.each([
	["objective_wrong_org", "NOT_FOUND"],
	["objective_inactive", "BAD_REQUEST"],
] as const)(
	"rejects a purpose repair with %s before writing",
	async (purposeCode, code) => {
		mocks.access.mockResolvedValue({ ...item, objectiveId: null });
		mocks.purpose.mockRejectedValue(
			new WorkItemPurposeError(purposeCode, "Objective validation detail"),
		);
		await expect(
			updateSpecification({ workClass: "objective" }),
		).rejects.toMatchObject({ code });
		expect(mocks.update).not.toHaveBeenCalled();
	},
);

it("refuses a move combined with purpose repair", async () => {
	mocks.access.mockResolvedValue({
		...item,
		workClass: "maintenance",
		objectiveId: null,
		purposeExceptionExpiresAt: "2026-11-01T00:00:00.000Z",
	});
	await expect(
		updateSpecification({
			projectId: TARGET,
			purposeExceptionExpiresAt: "2026-11-20T00:00:00.000Z",
		}),
	).rejects.toMatchObject({ code: "BAD_REQUEST" });
	expect(mocks.update).not.toHaveBeenCalled();
});
