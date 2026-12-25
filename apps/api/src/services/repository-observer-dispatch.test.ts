import { beforeEach, expect, it, vi } from "vite-plus/test";
import { RepositoryEventSchema } from "@tedix/api-contract/schemas/repository-observer";
import type { BaseContext } from "../rpc/orpc";
const deps = vi.hoisted(() => ({
	project: vi.fn(),
	lessons: vi.fn(),
	create: vi.fn(),
	get: vi.fn(),
	enqueue: vi.fn(),
	createAlert: vi.fn(),
	refreshAlerts: vi.fn(),
	settleCi: vi.fn(),
	settleShip: vi.fn(),
	schedule: vi.fn(),
}));
vi.mock("@orpc/server", async (importOriginal) => ({
	...(await importOriginal<typeof import("@orpc/server")>()),
	createRouterClient: () => ({ enqueueMessage: deps.enqueue }),
}));
vi.mock("@tedix/db/queries/work-items/interaction-creation", () => ({
	createWorkInteraction: deps.createAlert,
}));
vi.mock("@tedix/db/queries/work-items/interaction-ci-alerts", () => ({
	createRepositoryCiAlert: deps.createAlert,
	refreshRepositoryCiAlerts: deps.refreshAlerts,
}));
vi.mock("@tedix/db/queries/projects/crud", () => ({
	getProjectByIdForOrganization: deps.project,
}));
vi.mock("@tedix/db/queries/memory-graph/agent-lessons", () => ({
	listApprovedAgentLessons: deps.lessons,
}));
vi.mock("@tedix/db/queries/repository-observations", () => ({
	createRepositoryObservation: deps.create,
	getRepositoryObservation: deps.get,
}));
vi.mock("@tedix/db/queries/repository-observer-settlement", () => ({
	settleRecoveredRepositoryCiObservations: deps.settleCi,
	listOpenShipFailureCommits: async () => [],
	settleRecoveredRepositoryShipObservations: deps.settleShip,
}));
vi.mock("@tedix/db/queries/repository-observer-claims", () => ({
	claimRepositoryObserverWake: async () => true,
	releaseRepositoryObserverWake: async () => {},
}));
vi.mock("@tedix/db/queries/skill-schedules/reads", () => ({
	getSkillSchedule: deps.schedule,
}));
vi.mock("./situational-recall", () => ({
	triggersOf: () => ({ keywords: ["ship_red"] }),
}));
import { observeRepositoryEvent } from "./repository-observer";
import { ownedObservation } from "./repository-observer-config";
const context = { db: {}, tediId: "owner-tedi" } as unknown as BaseContext;
const event = RepositoryEventSchema.parse({
	projectId: "11111111-1111-4111-8111-111111111111",
	repository: "example/product",
	branch: "main",
	sha: "a".repeat(40),
	kind: "ship_red",
	occurredAt: "2026-10-17T10:00:00Z",
	summary: "A failure",
	evidenceUrl: "https://github.com/example/ops/actions/runs/123",
});
beforeEach(() => {
	vi.clearAllMocks();
	deps.schedule.mockResolvedValue({ enabled: false });
	deps.refreshAlerts.mockResolvedValue([]);
	deps.project.mockResolvedValue({
		id: event.projectId,
		objectiveId: "objective",
		status: "active",
		metadata: {
			repositoryObserver: {
				repository: "example/product",
				ownerTediId: "22222222-2222-4222-8222-222222222222",
				escalationUserId: "human",
				instructions: "Read exact current failure evidence before reporting.",
			},
		},
	});
	deps.lessons.mockResolvedValue([
		{
			id: "lesson",
			content: "Inspect the provider failure",
			updatedAt: "revision",
			metadata: {},
		},
	]);
	deps.get.mockResolvedValue(null);
	deps.create.mockImplementation(async (_db, input) => ({
		...input,
		metadata: input.metadata,
	}));
	deps.enqueue.mockResolvedValue({ status: "queued" });
});
async function configurePolicy(pauseWithFactorySchedule?: boolean) {
	const project = await deps.project();
	const configured = {
		...project,
		metadata: {
			...project.metadata,
			factory: { skillId: "factory-skill" },
			repositoryObserver: {
				...project.metadata.repositoryObserver,
				...(pauseWithFactorySchedule === undefined
					? {}
					: { pauseWithFactorySchedule }),
			},
		},
	};
	deps.project.mockResolvedValue(configured);
	return configured;
}

it.each([undefined, true])(
	"policy %s preserves paused and missing schedule rejection",
	async (policy) => {
		await configurePolicy(policy);
		for (const schedule of [{ enabled: false }, undefined]) {
			deps.schedule.mockResolvedValue(schedule);
			await expect(
				observeRepositoryEvent(context, "org-example", event),
			).rejects.toMatchObject({ code: "CONFLICT" });
		}
		expect(deps.schedule).toHaveBeenCalledWith(
			context.db,
			"factory-skill",
			"org-example",
		);
		expect(deps.create).not.toHaveBeenCalled();
		expect(deps.lessons).not.toHaveBeenCalled();
		expect(deps.enqueue).not.toHaveBeenCalled();
	},
);

it("returns a retryable error when the observer enqueue fails", async () => {
	await configurePolicy(false);
	deps.enqueue.mockResolvedValueOnce({ status: "failed" });

	await expect(
		observeRepositoryEvent(context, "org-example", event),
	).rejects.toMatchObject({
		code: "SERVICE_UNAVAILABLE",
		message: "Observer dispatch failed; retry the same event",
	});
});

it.each([{ repository: "attacker/fork" }, { branch: "other" }])(
	"independent policy still rejects mismatched events %s",
	async (mismatch) => {
		await configurePolicy(false);
		await expect(
			observeRepositoryEvent(context, "org-example", { ...event, ...mismatch }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(deps.create).not.toHaveBeenCalled();
		expect(deps.enqueue).not.toHaveBeenCalled();
	},
);

it.each(["archived", "paused"])(
	"independent policy still rejects a %s project",
	async (status) => {
		const project = await configurePolicy(false);
		deps.project.mockResolvedValue({ ...project, status });
		await expect(
			observeRepositoryEvent(context, "org-example", event),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(deps.create).not.toHaveBeenCalled();
		expect(deps.enqueue).not.toHaveBeenCalled();
	},
);

it("independent policy retains organization-scoped lookup and configured reporting owner", async () => {
	await configurePolicy(false);
	deps.get.mockResolvedValue({ id: "observation", projectId: event.projectId });
	await expect(
		ownedObservation(context, "org-example", "observation"),
	).rejects.toMatchObject({ code: "FORBIDDEN" });
	deps.project.mockResolvedValue(undefined);
	await expect(
		observeRepositoryEvent(context, "other-org", event),
	).rejects.toMatchObject({ code: "NOT_FOUND" });
	expect(deps.project).toHaveBeenLastCalledWith(
		context.db,
		"other-org",
		event.projectId,
	);
	expect(deps.create).not.toHaveBeenCalled();
	expect(deps.enqueue).not.toHaveBeenCalled();
});
