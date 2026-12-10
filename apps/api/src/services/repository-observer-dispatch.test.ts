import { beforeEach, expect, it, vi } from "vite-plus/test";
import {
	RepositoryEventSchema,
	RepositoryObserverConfigSchema,
} from "@tedix/api-contract/schemas/repository-observer";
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
vi.mock("@tedix/db/queries/work-items/interactions", () => ({
	createWorkInteraction: deps.createAlert,
	createRepositoryCiAlert: deps.createAlert,
	refreshRepositoryCiAlerts: deps.refreshAlerts,
}));
vi.mock("@tedix/db/queries/projects", () => ({
	getProjectByIdForOrganization: deps.project,
}));
vi.mock("@tedix/db/queries/memory-graph/agent-lessons", () => ({
	listApprovedAgentLessons: deps.lessons,
}));
vi.mock("@tedix/db/queries/repository-observer", () => ({
	createRepositoryObservation: deps.create,
	getRepositoryObservation: deps.get,
	settleRecoveredRepositoryCiObservations: deps.settleCi,
	settleRecoveredRepositoryShipObservations: deps.settleShip,
	claimRepositoryObserverWake: async () => true,
	releaseRepositoryObserverWake: async () => {},
}));
vi.mock("@tedix/db/queries/skill-schedules", () => ({
	getSkillSchedule: deps.schedule,
}));
vi.mock("./situational-recall", () => ({
	triggersOf: () => ({ keywords: ["ship_red"] }),
}));
import {
	observeRepositoryEvent,
	ownedObservation,
	escalateObserver,
} from "./repository-observer";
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
it("anchors the deadline to the actual incident and reuses the same dispatch identity", async () => {
	await observeRepositoryEvent(context, "org-example", event);
	await observeRepositoryEvent(context, "org-example", event);
	expect(deps.create.mock.calls[0]?.[1]?.deadline).toBe(
		"2026-10-17T10:30:00.000Z",
	);
	expect(deps.create.mock.calls[0]?.[1]?.metadata.lessons[0]?.id).toBe(
		"lesson",
	);
	expect(deps.enqueue.mock.calls[0]?.[0]?.idempotencyKey).toBe(
		deps.enqueue.mock.calls[1]?.[0]?.idempotencyKey,
	);
});
it("records each CI attempt separately without waking or settling incidents", async () => {
	const result = {
		...event,
		kind: "ci_result" as const,
		surface: "post-deploy",
	};
	const record = (attempt: number) =>
		observeRepositoryEvent(context, "org-example", {
			...result,
			evidenceUrl: `${result.evidenceUrl}/attempts/${attempt}`,
		});
	const first = await record(1);
	expect(await record(1)).toEqual(first);
	expect((await record(2)).workItemId).not.toBe(first.workItemId);
	expect(deps.create.mock.calls[0]?.[1]).toMatchObject({
		title: `CI result post-deploy ${event.sha}`,
		summary: result.summary,
	});
	expect(deps.enqueue).not.toHaveBeenCalled();
	expect(deps.settleCi).not.toHaveBeenCalled();
});
it("rejects an event from another repository before reading lessons", async () => {
	await expect(
		observeRepositoryEvent(context, "org-example", {
			...event,
			repository: "attacker/fork",
		}),
	).rejects.toMatchObject({ code: "BAD_REQUEST" });
	expect(deps.lessons).not.toHaveBeenCalled();
});
it("uses the reused incident for dispatch and forwards only successful Ship steps for recovery", async () => {
	deps.create.mockResolvedValueOnce({
		id: "existing-alert",
		metadata: { targetWorkItemId: "existing-alert" },
	});
	const result = await observeRepositoryEvent(context, "org-example", {
		...event,
		sha: "b".repeat(40),
		summary: JSON.stringify({
			jobs: [
				{ name: "contracts", conclusion: "success" },
				{ name: "deploy", conclusion: "failure" },
				{ name: "smoke", conclusion: "skipped" },
			],
		}),
	});
	expect(result.observationId).toBe("existing-alert");
	expect(deps.enqueue.mock.calls[0]?.[0]?.conversationId).toBe(
		"repository-observer:existing-alert",
	);
	expect(deps.settleShip).toHaveBeenCalledWith(
		{},
		expect.objectContaining({ green: false, recoveredSteps: ["contracts"] }),
	);
});
it("does not let an external caller report as the configured tedi", async () => {
	deps.get.mockResolvedValue({ id: "observation", projectId: event.projectId });
	await expect(
		ownedObservation(context, "org-example", "observation"),
	).rejects.toMatchObject({ code: "FORBIDDEN" });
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
			).rejects.toMatchObject({ code: "FORBIDDEN" });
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

it("defaults legacy config to following the factory schedule", async () => {
	const config = (await deps.project()).metadata.repositoryObserver;
	expect(
		RepositoryObserverConfigSchema.parse(config).pauseWithFactorySchedule,
	).toBe(true);
	expect(
		RepositoryObserverConfigSchema.parse({
			...config,
			pauseWithFactorySchedule: false,
		}).pauseWithFactorySchedule,
	).toBe(false);
	expect(
		RepositoryObserverConfigSchema.safeParse({
			...config,
			pauseWithFactorySchedule: "false",
		}).success,
	).toBe(false);
});

it("accepts events with the default policy when the factory schedule is enabled", async () => {
	await configurePolicy();
	deps.schedule.mockResolvedValue({ enabled: true });
	await observeRepositoryEvent(context, "org-example", event);
	expect(deps.create).toHaveBeenCalledTimes(1);
	expect(deps.enqueue).toHaveBeenCalledTimes(1);
});

it.each([{ enabled: false }, undefined])(
	"explicit independent policy dispatches without touching schedule %s",
	async (schedule) => {
		const project = await configurePolicy(false);
		deps.schedule.mockResolvedValue(schedule);
		const red = { ...event, kind: "ci_red" as const };
		const first = await observeRepositoryEvent(context, "org-example", red);
		expect(deps.create).toHaveBeenCalledTimes(1);
		expect(deps.enqueue).toHaveBeenCalledTimes(1);
		expect(deps.enqueue).toHaveBeenCalledWith(
			expect.objectContaining({
				tediId: project.metadata.repositoryObserver.ownerTediId,
				idempotencyKey: first.observationId,
			}),
		);
		const second = await observeRepositoryEvent(context, "org-example", red);
		expect(second.observationId).toBe(first.observationId);
		expect(deps.enqueue.mock.calls[1]?.[0]?.idempotencyKey).toBe(
			first.observationId,
		);
		expect(deps.schedule).not.toHaveBeenCalled();
		expect(project.metadata.factory).toEqual({ skillId: "factory-skill" });
	},
);

it("wakes for a new CI failure on the same incident after its previous turn failed", async () => {
	const red = {
		...event,
		kind: "ci_red" as const,
		surface: "hosted-full",
	};
	const failedRun = (run: number) => ({
		...red,
		evidenceUrl: `https://github.com/example/product/actions/runs/${run}`,
		summary: `Hosted suite failed
Workspace tests: failure https://github.com/example/product/actions/runs/${run}/job/12`,
	});
	let incidentId: string | undefined;
	deps.create.mockImplementation(async (_db, input) => ({
		id: (incidentId ??= input.id),
		disposition: "proposed",
	}));
	deps.enqueue.mockImplementation(async ({ idempotencyKey }) => ({
		status: idempotencyKey === incidentId ? "failed" : "queued",
	}));

	await expect(
		observeRepositoryEvent(context, "org-example", failedRun(123)),
	).rejects.toThrow("Observer dispatch failed");
	const next = failedRun(124);
	for (const delivery of [next, next]) {
		await expect(
			observeRepositoryEvent(context, "org-example", delivery),
		).resolves.toMatchObject({ observationId: incidentId, status: "queued" });
	}
	const [first, second, retry] = deps.enqueue.mock.calls.map(
		([input]) => input,
	);
	expect(second.conversationId).toBe(first.conversationId);
	expect(second.idempotencyKey).not.toBe(first.idempotencyKey);
	expect(retry.idempotencyKey).toBe(second.idempotencyKey);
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

it("keys CI Work by job and failing steps across commits, excluding the failed aggregate", async () => {
	const red = (run: number, sha: string, failedStep: string) => {
		const evidenceUrl = `https://github.com/example/product/actions/runs/${run}`;
		return {
			...event,
			kind: "ci_red" as const,
			surface: "post-deploy",
			sha,
			evidenceUrl,
			summary: [
				"Post-deploy watch failed",
				`Workspace API: failure ${evidenceUrl}/job/23 | ${JSON.stringify([[failedStep, "failure"]])}`,
				`Hosted suite @ ${sha}: failure ${evidenceUrl}/job/24`,
			].join("\n"),
		};
	};
	await observeRepositoryEvent(
		context,
		"org-example",
		red(1, "a".repeat(40), "Test suite"),
	);
	await observeRepositoryEvent(
		context,
		"org-example",
		red(2, "b".repeat(40), "Test suite"),
	);
	await observeRepositoryEvent(
		context,
		"org-example",
		red(3, "c".repeat(40), "Install"),
	);
	const inputs = deps.create.mock.calls.map(([, input]) => input);
	expect(inputs).toHaveLength(3);
	expect(inputs[0]?.id).not.toBe(inputs[1]?.id);
	expect(inputs[0]?.metadata.ciIncidentKey).toBe(
		inputs[1]?.metadata.ciIncidentKey,
	);
	expect(inputs[0]?.metadata.ciIncidentKey).not.toBe(
		inputs[2]?.metadata.ciIncidentKey,
	);
	expect(inputs[0]?.title).toBe("Red CI post-deploy Workspace API");
});

it("refreshes one open CI alert across failing commits and closes it on green", async () => {
	const config = (await deps.project()).metadata.repositoryObserver;
	const red = {
		...event,
		kind: "ci_red" as const,
		surface: "full-suite-hourly",
	};
	const row = (event: typeof red) => ({
		id: event.sha,
		title: `Red CI ${event.surface} ${event.sha.slice(0, 9)}`,
		metadata: { event },
	});
	await observeRepositoryEvent(context, "org-example", red);
	await escalateObserver(
		context,
		"org-example",
		row(red),
		config,
		"Tests failed",
	);
	expect(deps.createAlert).toHaveBeenCalledTimes(1);
	deps.refreshAlerts.mockResolvedValue([{ id: "alert" }]);
	const next = { ...red, sha: "b".repeat(40) };
	await observeRepositoryEvent(context, "org-example", next);
	await escalateObserver(
		context,
		"org-example",
		row(next),
		config,
		"Tests still fail",
	);
	expect(deps.createAlert).toHaveBeenCalledTimes(1);
	expect(deps.refreshAlerts).toHaveBeenLastCalledWith(
		context.db,
		expect.objectContaining({ sha: next.sha, green: false }),
	);
	deps.enqueue.mockClear();
	const result = await observeRepositoryEvent(context, "org-example", {
		...next,
		kind: "ci_green",
	});
	expect(result.status).toBe("recovered");
	expect(deps.settleCi).toHaveBeenCalledWith(
		context.db,
		expect.objectContaining({ surface: next.surface, orgId: "org-example" }),
	);
	expect(deps.settleCi.mock.invocationCallOrder[0]).toBeLessThan(
		deps.refreshAlerts.mock.invocationCallOrder.at(-1)!,
	);
	expect(deps.refreshAlerts).toHaveBeenLastCalledWith(
		context.db,
		expect.objectContaining({ sha: next.sha, green: true }),
	);
	expect(deps.enqueue).not.toHaveBeenCalled();
});
