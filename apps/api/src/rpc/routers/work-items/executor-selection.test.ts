import { workExecutorReference } from "@tedix/api-contract/schemas/work-execution";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../../orpc";
import type { SpecificationUpdateInput } from "./specification-update-input";
const mocks = vi.hoisted(() => ({
	access: vi.fn(),
	actor: vi.fn(),
	update: vi.fn(),
	project: vi.fn(),
	tedis: vi.fn(),
}));
vi.mock("@tedix/db/queries/tedi-roster", async (original) => ({
	...(await original<typeof import("@tedix/db/queries/tedi-roster")>()),
	getTedisByOrganization: mocks.tedis,
}));
vi.mock("@tedix/db/queries/projects/crud", async (original) => ({
	...(await original<typeof import("@tedix/db/queries/projects/crud")>()),
	getProjectByIdForOrganization: mocks.project,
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
import { proposalTedi, taskTedis } from "./proposal-start-helpers";
import { updateSpecificationProcedure } from "./work-item-update-specification";
const item = {
	id: "11111111-1111-4111-8111-111111111111",
	orgId: "org-acme",
	version: 2,
};
function update(input: Omit<SpecificationUpdateInput, "id">) {
	return updateSpecificationProcedure["~orpc"].handler!({
		input: { id: item.id, expectedWorkItemVersion: item.version, ...input },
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
});

it("lets a tedi steward assign a human executor", async () => {
	mocks.actor.mockResolvedValue({ type: "tedi", id: "example-steward" });
	await update({ executorReference: workExecutorReference("human") });
	expect(mocks.update).toHaveBeenCalledWith(
		{},
		expect.objectContaining({
			executorReference: { type: "human", id: "human" },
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
	mocks.project.mockResolvedValue({ leadTediId: "example-lead" });
	await update({ executorReference: workExecutorReference("codex") });
	expect(mocks.update).toHaveBeenCalledWith(
		{},
		expect.objectContaining({ stewardType: undefined, stewardId: undefined }),
	);
});

it("does not add the project lead when an owner explicitly requests no steward", async () => {
	mocks.actor.mockResolvedValue({ type: "user", id: "acme-owner" });
	mocks.access.mockResolvedValue({
		...item,
		projectId: "example-project",
		stewardType: null,
		stewardId: null,
	});
	mocks.project.mockResolvedValue({ leadTediId: "example-lead" });
	await update({
		executorReference: workExecutorReference("codex"),
		stewardType: null,
		stewardId: null,
	});
	expect(mocks.update).toHaveBeenCalledWith(
		{},
		expect.objectContaining({ stewardType: null, stewardId: null }),
	);
});

it("lets a tedi steward mark a lane ready without assigning an executor", async () => {
	mocks.actor.mockResolvedValue({ type: "tedi", id: "acme-lead" });
	await update({ laneDispatch: { state: "ready" } });
	expect(mocks.update).toHaveBeenCalledWith(
		{},
		expect.objectContaining({
			executorReference: undefined,
			laneDispatch: { state: "ready" },
		}),
	);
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
		]) {
			await expect(update(input)).rejects.toMatchObject({ code: "FORBIDDEN" });
		}
		expect(mocks.update).not.toHaveBeenCalled();
	},
);

it("shows a person the tedi that will start, and never someone else's", async () => {
	const tedi = (id: string, createdAt: string, more = {}) => ({
		id,
		slug: id,
		name: id,
		displayName: null,
		createdAt,
		status: "active",
		scope: "organization",
		ownerUserId: null,
		mcpCapabilityProfile: "standard",
		...more,
	});
	const personal = (ownerUserId: string) => ({
		scope: "personal",
		ownerUserId,
		mcpCapabilityProfile: "org_admin",
	});
	mocks.tedis.mockResolvedValue([
		tedi("anas", "2026-01-01", personal("ana")),
		tedi("paused", "2026-01-02", { status: "paused" }),
		tedi("bos", "2026-01-03", personal("bo")),
		tedi("shared", "2026-01-04"),
	]);
	const context = { db: {} } as BaseContext;
	for (const [person, ids] of [
		["ana", ["anas", "shared"]],
		["bo", ["bos", "shared"]],
		["cy", ["shared"]],
	] as const) {
		const shown = await taskTedis(context, item.orgId, person);
		expect(shown.data.map(({ id }) => id)).toEqual(ids);
		const starts = await proposalTedi(context, item.orgId, undefined, person);
		expect(shown.defaultTediId).toBe(starts?.id);
	}
	expect(await proposalTedi(context, item.orgId, "anas", "bo")).toBeNull();
});
