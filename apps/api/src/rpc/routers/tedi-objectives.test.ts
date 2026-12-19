import { createRouterClient } from "@orpc/server";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";
import { tediObjectivesContractRouter } from "./tedi-objectives";

const mocks = vi.hoisted(() => ({
	createObjective: vi.fn(),
	getMemberByCanonicalUserId: vi.fn(),
	getMemberByUserId: vi.fn(),
	getObjectiveById: vi.fn(),
	getPurposeCharterById: vi.fn(),
	getTediByIdForOrganization: vi.fn(),
	updateObjective: vi.fn(),
}));

vi.mock("@tedix/db/queries/member-reads", async (original) => ({
	...(await original<Record<string, unknown>>()),
	getMemberByCanonicalUserId: mocks.getMemberByCanonicalUserId,
	getMemberByUserId: mocks.getMemberByUserId,
}));

vi.mock("@tedix/db/queries/organization-purpose/charter-revisions", () => ({
	getPurposeCharterById: mocks.getPurposeCharterById,
}));

vi.mock("@tedix/db/queries/tedi-objectives", async (original) => ({
	...(await original<Record<string, unknown>>()),
	createObjective: mocks.createObjective,
	getObjectiveById: mocks.getObjectiveById,
	updateObjective: mocks.updateObjective,
}));

vi.mock("@tedix/db/queries/tedi-reads", async (original) => ({
	...(await original<typeof import("@tedix/db/queries/tedi-reads")>()),
	getTediByIdForOrganization: mocks.getTediByIdForOrganization,
}));

const orgId = "10000000-0000-4000-8000-000000000001";
const tediId = "20000000-0000-4000-8000-000000000001";
const goalId = "30000000-0000-4000-8000-000000000001";
const goal = {
	id: goalId,
	orgId,
	tediId,
	accountableOwnerType: "tedi",
	accountableOwnerId: tediId,
	purposeCharterId: null,
	title: "Improve export reliability",
	description: null,
	approach: null,
	successCriteria: null,
	constraints: null,
	type: "standing",
	status: "active",
	riskLevel: "medium",
	priority: 0,
	gateConfig: null,
	budgetConfig: null,
	progress: null,
	createdAt: "2026-11-01T00:00:00.000Z",
	updatedAt: null,
	completedAt: null,
};

function objectiveClient(userRole: "owner" | "member") {
	const context = {
		authType: "user",
		db: {},
		env: { ENVIRONMENT: "test" },
		headers: new Headers(),
		organizationId: orgId,
		url: new URL("https://api.tedix.test/rpc/tediObjectives"),
		user: { sub: "person-subject", roles: [], permissions: [] },
		userPermissionOverrides: ["tedis:update"],
		userRole,
	} as BaseContext;
	return createRouterClient(tediObjectivesContractRouter, { context });
}

beforeEach(() => {
	vi.resetAllMocks();
	mocks.getTediByIdForOrganization.mockResolvedValue({
		id: tediId,
		organizationId: orgId,
		retiredAt: null,
	});
	mocks.getObjectiveById.mockResolvedValue(goal);
	mocks.createObjective.mockImplementation(async (_db, params) => ({
		...goal,
		tediId: params.tediId ?? null,
		accountableOwnerType: params.accountableOwnerType,
		accountableOwnerId: params.accountableOwnerId,
	}));
	mocks.updateObjective.mockImplementation(async (_db, _id, params) => ({
		...goal,
		...params.owner,
	}));
});

it("creates a goal for the signed-in person without assigning a tedi", async () => {
	mocks.getMemberByUserId.mockResolvedValue({
		userId: "person-1",
		kind: "human",
		status: "active",
	});
	await expect(
		objectiveClient("member").create({ orgId, title: goal.title }),
	).resolves.toMatchObject({
		accountableOwnerType: "user",
		accountableOwnerId: "person-1",
		tediId: null,
	});
	expect(mocks.getTediByIdForOrganization).not.toHaveBeenCalled();
});

it("checks reassignment authority and verifies the new owner in the goal's organization", async () => {
	const input = {
		id: goalId,
		accountableOwnerType: "user" as const,
		accountableOwnerId: "person-2",
	};
	await expect(objectiveClient("member").update(input)).rejects.toMatchObject({
		code: "FORBIDDEN",
		message: "Cannot assign the goal owner",
	});
	expect(mocks.getMemberByCanonicalUserId).not.toHaveBeenCalled();
	await expect(objectiveClient("owner").update(input)).rejects.toMatchObject({
		code: "BAD_REQUEST",
	});
	expect(mocks.getMemberByCanonicalUserId).toHaveBeenCalledWith(
		expect.anything(),
		orgId,
		input.accountableOwnerId,
	);
	expect(mocks.updateObjective).not.toHaveBeenCalled();

	mocks.getMemberByCanonicalUserId.mockResolvedValue({
		userId: input.accountableOwnerId,
		kind: "human",
		status: "active",
	});
	await expect(objectiveClient("owner").update(input)).resolves.toMatchObject({
		accountableOwnerType: input.accountableOwnerType,
		accountableOwnerId: input.accountableOwnerId,
		tediId,
	});
});

it("keeps tedi-backed creation compatible and accepts a team owner without a tedi", async () => {
	const client = objectiveClient("owner");
	await expect(
		client.create({ orgId, tediId, title: goal.title }),
	).resolves.toMatchObject({
		accountableOwnerType: "tedi",
		accountableOwnerId: tediId,
		tediId,
	});
	await expect(
		client.create({
			orgId,
			title: goal.title,
			accountableOwnerType: "team",
			accountableOwnerId: "engineering",
		}),
	).resolves.toMatchObject({
		accountableOwnerType: "team",
		accountableOwnerId: "engineering",
		tediId: null,
	});
	await expect(
		client.update({ id: goalId, accountableOwnerType: "user" }),
	).rejects.toMatchObject({ code: "BAD_REQUEST" });
	expect(mocks.updateObjective).not.toHaveBeenCalled();
});

it("returns the same not-found error for foreign and missing purpose charters", async () => {
	const foreignCharter = {
		id: "40000000-0000-4000-8000-000000000001",
		orgId: "10000000-0000-4000-8000-000000000002",
	};
	const missingCharterId = "40000000-0000-4000-8000-000000000002";
	mocks.getPurposeCharterById.mockImplementation(
		async (_db, id, charterOrgId) =>
			id === foreignCharter.id &&
			(charterOrgId === undefined || charterOrgId === foreignCharter.orgId)
				? foreignCharter
				: undefined,
	);

	const client = objectiveClient("owner");
	for (const purposeCharterId of [foreignCharter.id, missingCharterId]) {
		await expect(
			client.update({ id: goalId, purposeCharterId }),
		).rejects.toMatchObject({
			code: "NOT_FOUND",
			message: "Purpose Charter not found",
		});
	}
	expect(mocks.updateObjective).not.toHaveBeenCalled();
});

it("returns not-found when the objective update matches no row", async () => {
	mocks.updateObjective.mockResolvedValue(undefined);
	await expect(
		objectiveClient("owner").update({ id: goalId, title: "New title" }),
	).rejects.toMatchObject({
		code: "NOT_FOUND",
		message: "Objective not found",
	});
});
