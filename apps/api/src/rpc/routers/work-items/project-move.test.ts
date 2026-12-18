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
function move(input: Record<string, unknown> = {}) {
	return updateSpecificationProcedure["~orpc"].handler!({
		input: { id: item.id, projectId: TARGET, ...input },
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
	mocks.update.mockResolvedValue(item);
	mocks.project.mockResolvedValue({ key: "B", objectiveId: "objective-b" });
});

it("moves owner Work to another project and takes that project's objective", async () => {
	await move();
	expect(mocks.project).toHaveBeenCalledWith(
		{},
		{ orgId: "org-acme", projectId: TARGET },
	);
	expect(mocks.update).toHaveBeenCalledWith(
		{},
		expect.objectContaining({
			projectId: TARGET,
			objectiveId: "objective-b",
			expectedWorkItemVersion: 3,
		}),
	);
});

it("keeps operational purpose when operational Work moves", async () => {
	mocks.access.mockResolvedValue({
		...item,
		workClass: "maintenance",
		objectiveId: null,
	});
	mocks.project.mockResolvedValue({ key: "B", objectiveId: null });
	await move();
	expect(mocks.update).toHaveBeenCalledWith(
		{},
		expect.objectContaining({ projectId: TARGET, objectiveId: undefined }),
	);
});

it.each([
	[
		"a tedi",
		() => mocks.actor.mockResolvedValue({ type: "tedi", id: "steward" }),
		"owner/admin controlled",
	],
	[
		"a project in another organization",
		() =>
			mocks.project.mockRejectedValue(
				new WorkItemProjectError("wrong_org", "other org"),
			),
		"Project not found",
	],
	[
		"objective Work into a project without an objective",
		() => mocks.project.mockResolvedValue({ key: "B", objectiveId: null }),
		"project with an objective",
	],
])("refuses moving %s", async (_label, arrange, message) => {
	arrange();
	await expect(move()).rejects.toThrow(message);
	expect(mocks.update).not.toHaveBeenCalled();
});

it.each([
	["objective_not_found", "NOT_FOUND", "Objective not found"],
	["objective_wrong_org", "NOT_FOUND", "Objective not found"],
	["objective_inactive", "BAD_REQUEST", "Objective validation detail"],
] as const)(
	"maps a purpose repair error with code %s",
	async (purposeCode, code, message) => {
		mocks.access.mockResolvedValue({ ...item, objectiveId: null });
		mocks.purpose.mockRejectedValue(
			new WorkItemPurposeError(purposeCode, "Objective validation detail"),
		);
		await expect(
			move({ projectId: undefined, workClass: "objective" }),
		).rejects.toMatchObject({ code, message });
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
		move({ purposeExceptionExpiresAt: "2026-11-20T00:00:00.000Z" }),
	).rejects.toThrow("separate updates");
	expect(mocks.update).not.toHaveBeenCalled();
});

it("allows project moves only with the organization grant flag", async () => {
	mocks.actor.mockResolvedValue({
		type: "external_agent",
		id: "agent",
		canMoveProject: true,
	});
	await move();
	expect(mocks.update).toHaveBeenCalledWith(
		{},
		expect.objectContaining({
			projectId: TARGET,
			actor: expect.objectContaining({ type: "external_agent", id: "agent" }),
		}),
	);
	mocks.actor.mockResolvedValue({
		type: "external_agent",
		id: "agent",
		canMoveProject: false,
	});
	await expect(move()).rejects.toMatchObject({ code: "FORBIDDEN" });
});
