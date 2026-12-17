import { createRouterClient } from "@orpc/server";
import { createHash } from "node:crypto";
import { SkillRunSummarySchema } from "@tedix/api-contract/schemas/skill-run-schemas";
import type { SkillRun } from "@tedix/db/schema/cognitive";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";

const mocks = vi.hoisted(() => ({
	createWorkItem: vi.fn(),
	getWorkItemBySourceIntentId: vi.fn(),
	deleteFactsByRunId: vi.fn(),
	deleteRunArtifacts: vi.fn(),
	getOrganizationById: vi.fn(),
	getSkillEntry: vi.fn(),
	updateSkillEntry: vi.fn(),
	adoptSkillImprovementCopy: vi.fn(),
	removeSkillImprovementCopy: vi.fn(),
	validateSkillInput: vi.fn(),
	syncSkillScheduleProjection: vi.fn(),
	getSkillRun: vi.fn(),
	listWorkItems: vi.fn(),
	listSkillRunsForOrg: vi.fn(),
	listSkillRunsForSkill: vi.fn(),
	listSkillRunsForTedi: vi.fn(),
	listWorkflowRunEpochEvidence: vi.fn().mockResolvedValue(new Map()),
	listSkillWorkflowRetryCandidateRuns: vi.fn(),
	listRunArtifacts: vi.fn(),
	listRunArtifactsPage: vi.fn(),
	recordTediSubmissionStarted: vi.fn(),
	requestRunAbort: vi.fn(),
	retireSkillRunForRevocation: vi.fn(),
	restartTediSubmissionAttempt: vi.fn(),
	settleTediSubmission: vi.fn(),
	updateWorkItem: vi.fn(),
}));

vi.mock("../../kernel/runtime-submission-bridge", async (importOriginal) => {
	const actual =
		await importOriginal<
			typeof import("../../kernel/runtime-submission-bridge")
		>();
	return {
		...actual,
		recordTediSubmissionStarted: mocks.recordTediSubmissionStarted,
		requestRunAbort: mocks.requestRunAbort,
		restartTediSubmissionAttempt: mocks.restartTediSubmissionAttempt,
		settleTediSubmission: mocks.settleTediSubmission,
	};
});

vi.mock("@tedix/db/queries/skill-runs/create", () => ({
	createSkillRun: vi.fn(),
}));
vi.mock("@tedix/db/queries/skill-runs/reports", () => ({
	getSkillRun: mocks.getSkillRun,
	listSkillRunSnapshotsForSkill: vi.fn(),
}));
vi.mock("@tedix/db/queries/skill-runs/list", () => ({
	listSkillRunsForOrg: mocks.listSkillRunsForOrg,
	listSkillRunsForSkill: mocks.listSkillRunsForSkill,
	listSkillRunsForTedi: mocks.listSkillRunsForTedi,
	listSkillWorkflowRetryCandidateRuns:
		mocks.listSkillWorkflowRetryCandidateRuns,
}));
vi.mock("@tedix/db/queries/skill-runs/lifecycle", () => ({
	retireSkillRunForRevocation: mocks.retireSkillRunForRevocation,
	setSkillRunCostSummary: vi.fn(),
}));

vi.mock("@tedix/db/queries/skill-run-epochs", () => ({
	listWorkflowRunEpochEvidence: mocks.listWorkflowRunEpochEvidence,
}));

vi.mock("@tedix/db/queries/skill-run-artifacts", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@tedix/db/queries/skill-run-artifacts")
	>()),
	deleteRunArtifacts: mocks.deleteRunArtifacts,
}));
vi.mock("@tedix/db/queries/artifact-reads", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@tedix/db/queries/artifact-reads")
	>()),
	listRunArtifacts: mocks.listRunArtifacts,
	listRunArtifactsPage: mocks.listRunArtifactsPage,
}));

vi.mock(
	"@tedix/db/queries/memory-graph/fact-search",
	async (importOriginal) => ({
		...(await importOriginal<
			typeof import("@tedix/db/queries/memory-graph/fact-search")
		>()),
		deleteFactsByRunId: mocks.deleteFactsByRunId,
	}),
);

vi.mock(
	"@tedix/db/queries/work-items/work-item-create",
	async (importOriginal) => ({
		...(await importOriginal<
			typeof import("@tedix/db/queries/work-items/work-item-create")
		>()),
		createWorkItem: mocks.createWorkItem,
	}),
);
vi.mock(
	"@tedix/db/queries/work-items/work-item-specification",
	async (importOriginal) => ({
		...(await importOriginal<
			typeof import("@tedix/db/queries/work-items/work-item-specification")
		>()),
		updateWorkItem: mocks.updateWorkItem,
	}),
);
vi.mock(
	"@tedix/db/queries/work-items/work-item-reads",
	async (importOriginal) => ({
		...(await importOriginal<
			typeof import("@tedix/db/queries/work-items/work-item-reads")
		>()),
		getWorkItemBySourceIntentId: mocks.getWorkItemBySourceIntentId,
		listWorkItems: mocks.listWorkItems,
	}),
);

vi.mock("@tedix/db/queries/cognitive/skill-crud", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@tedix/db/queries/cognitive/skill-crud")
	>()),
	getSkillEntry: mocks.getSkillEntry,
	updateSkillEntry: mocks.updateSkillEntry,
}));

vi.mock(
	"@tedix/db/queries/cognitive/skill-validation",
	async (importOriginal) => ({
		...(await importOriginal<
			typeof import("@tedix/db/queries/cognitive/skill-validation")
		>()),
		validateSkillInput: mocks.validateSkillInput,
	}),
);
vi.mock("@tedix/db/queries/cognitive/skill-improvement-cleanup", () => ({
	adoptSkillImprovementCopy: mocks.adoptSkillImprovementCopy,
	removeSkillImprovementCopy: mocks.removeSkillImprovementCopy,
}));
vi.mock("./cognitive-skill-shared", async (importOriginal) => ({
	...(await importOriginal<typeof import("./cognitive-skill-shared")>()),
	syncSkillScheduleProjection: mocks.syncSkillScheduleProjection,
}));

vi.mock("@tedix/db/queries/organizations", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tedix/db/queries/organizations")>()),
	getOrganizationById: mocks.getOrganizationById,
}));

import {
	isHumanSkillActivator,
	workflowCertificationPassed,
} from "./skill-governance-checks";
import { skillsContractRouter } from "./cognitive";

const RUN: SkillRun = {
	id: "run-1",
	organizationId: "org-1",
	skillId: "skill-1",
	tediId: "tedi-1",
	workflowInstanceId: "workflow-1",
	executionEpoch: 7,
	restartRequestedAt: null,
	restartCommandId: null,
	workflowRetiredAt: null,
	runtimeEnvironment: "development",
	lastReconciledAt: null,
	status: "running",
	params: null,
	result: null,
	error: null,
	capabilityManifest: null,
	costSummary: null,
	workflowSource: "export default {}",
	skillDoc: "# Fixture",
	skillRevision: 1,
	skillSlug: "fixture",
	startedAt: "2026-07-12T00:00:00.000Z",
	completedAt: null,
	pausedAt: null,
	createdBy: null,
};

describe("workflow improvement governance", () => {
	it("only treats a signed-in user as a human activator", () => {
		expect(
			isHumanSkillActivator({
				authType: "user",
				user: { sub: "user-1" } as never,
			}),
		).toBe(true);
		expect(
			isHumanSkillActivator({
				authType: "service-binding",
				user: undefined,
			}),
		).toBe(false);
		expect(isHumanSkillActivator({ authType: "tedi", user: undefined })).toBe(
			false,
		);
	});

	it("requires an explicit passing correctness envelope", () => {
		expect(
			workflowCertificationPassed({ certification: { status: "passed" } }),
		).toBe(true);
		expect(
			workflowCertificationPassed({ certification: { passed: true } }),
		).toBe(true);
		expect(
			workflowCertificationPassed({
				certification: { overallStatus: "passed" },
			}),
		).toBe(true);
		expect(workflowCertificationPassed({ status: "completed" })).toBe(false);
		expect(
			workflowCertificationPassed({ certification: { passed: false } }),
		).toBe(false);
	});

	it("rejects self-attested certification after a failed workflow tool call", () => {
		expect(
			workflowCertificationPassed(
				{
					certification: {
						passed: true,
						overallStatus: "passed",
					},
				},
				[
					{
						path: "epochs/0/steps/x:synthesize-review/1/attempts/1/calls/run/1.json",
						outcome: "failure",
					},
				],
			),
		).toBe(false);
		expect(
			workflowCertificationPassed({ certification: { passed: true } }, [
				{
					path: "epochs/0/steps/x:gather/1/attempts/1/calls/run/1.json",
					outcome: "success",
				},
				{
					path: "outputs/x:gather.error.json",
					outcome: "failure",
				},
			]),
		).toBe(true);
	});

	it("accepts a failed tool call once a later attempt of its step succeeded", () => {
		const step = "epochs/0/steps/x:gather/1/attempts";
		const failedCall = {
			path: `${step}/1/calls/run/1.json`,
			outcome: "failure" as const,
		};
		const passed = { certification: { passed: true } };
		expect(
			workflowCertificationPassed(passed, [
				failedCall,
				{ path: `${step}/2.json`, outcome: "success" },
			]),
		).toBe(true);
		// The same attempt succeeding means the workflow carried on past it.
		expect(
			workflowCertificationPassed(passed, [
				failedCall,
				{ path: `${step}/1.json`, outcome: "success" },
			]),
		).toBe(false);
		expect(
			workflowCertificationPassed(passed, [
				failedCall,
				{
					path: "epochs/0/steps/x:other/2/attempts/2.json",
					outcome: "success",
				},
			]),
		).toBe(false);
	});
});

function createContext(
	fetch = vi.fn(),
	waitUntilPromises?: Promise<unknown>[],
): BaseContext {
	return {
		apiKey: {
			id: "api-key-1",
			name: "test",
			organizationId: "org-1",
			scopes: ["*"],
		},
		authType: "apikey",
		db: {} as BaseContext["db"],
		env: {
			ENVIRONMENT: "development",
			SKILL_RUNTIME: { fetch },
		} as unknown as CloudflareEnv,
		headers: new Headers(),
		organizationId: "org-1",
		rateLimiter: {
			limit: vi.fn(async () => ({ success: true })),
		} as unknown as RateLimit,
		url: new URL("https://api.tedix.test/rpc/skills"),
		...(waitUntilPromises
			? {
					waitUntil: (promise: Promise<unknown>) => {
						waitUntilPromises.push(promise);
					},
				}
			: {}),
	};
}

function workflowClient(
	fetch = vi.fn(),
	waitUntilPromises?: Promise<unknown>[],
) {
	return createRouterClient(skillsContractRouter, {
		context: createContext(fetch, waitUntilPromises),
	});
}

function runtimeFetch(body: object, status = 200) {
	return vi.fn<(url: string, init: RequestInit) => Promise<Response>>(
		async () => Response.json(body, { status }),
	);
}

describe("workflow improvement activation", () => {
	const proposal = {
		id: "proposal-1",
		organizationId: "org-1",
		tediId: "tedi-1",
		title: "Candidate",
		content: "# Candidate",
		successCount: 0,
		failureCount: 0,
		visibility: "private",
		paceLayer: "innovation",
		revision: 1,
		files: { "scripts/workflow.ts": RUN.workflowSource! },
		tags: [
			"workflow-improvement",
			"baseline-run:observed-run",
			"baseline-workflow:observed-hash",
			"candidate-workflow:outdated-hash",
		],
		sourceSkillId: "skill-1",
		sourceRevision: 1,
	};
	const baseline = { id: "skill-1", organizationId: "org-1", revision: 1 };
	const certifiedRun = {
		...RUN,
		skillId: proposal.id,
		status: "completed",
		result: { certification: { passed: true } },
	};
	const activation = {
		id: proposal.id,
		certificationRunId: RUN.id,
		reason: "Avoid duplicate requests",
	};

	beforeEach(() => {
		vi.clearAllMocks();
		mocks.updateSkillEntry.mockReset();
		mocks.getSkillEntry.mockImplementation(async (_db, id: string) =>
			id === proposal.id ? proposal : id === baseline.id ? baseline : null,
		);
		mocks.listRunArtifacts.mockResolvedValue([]);
		mocks.validateSkillInput.mockResolvedValue({
			valid: true,
			errors: [],
			warnings: [],
		});
		mocks.getSkillRun.mockResolvedValue(certifiedRun);
	});

	it.each([
		{ skillRevision: 0 },
		{ skillRevision: null },
		{ workflowSource: "export default { changed: true }" },
		{ workflowSource: null },
	])("refuses stale or missing run provenance: %j", async (provenance) => {
		mocks.getSkillRun.mockResolvedValue({ ...certifiedRun, ...provenance });
		await expect(
			workflowClient().activateWorkflowImprovement(activation),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(mocks.adoptSkillImprovementCopy).not.toHaveBeenCalled();
	});

	const revisedSource = "export default { changed: true }";
	it.each([
		{ files: { "scripts/workflow.ts": revisedSource } },
		{
			files: { "scripts/workflow.ts": revisedSource },
			tags: ["custom", "baseline-run:forged", "candidate-workflow:forged"],
		},
		{ content: "# Revised instructions" },
		{ files: { ...proposal.files, "references/guide.md": "changed" } },
		{ files: {} },
	])(
		"invalidates old certification after revising a proposal: %j",
		async (patch) => {
			let current = { ...proposal };
			mocks.getSkillEntry.mockImplementation(async (_db, id: string) =>
				id === proposal.id ? current : baseline,
			);
			mocks.updateSkillEntry.mockImplementation(async (_db, _id, updates) => {
				current = { ...current, ...updates };
			});
			const client = workflowClient();
			const { entry } = await client.reviseWorkshop({
				id: proposal.id,
				...patch,
			});
			expect(entry.revision).toBe(2);
			const files: Record<string, string> = patch.files ?? proposal.files;
			expect(entry.files).toEqual(files);
			const source = files["scripts/workflow.ts"];
			expect(entry.tags).toEqual([
				...(patch.tags ? ["custom"] : []),
				"workflow-improvement",
				"baseline-run:observed-run",
				"baseline-workflow:observed-hash",
				...(source
					? [
							`candidate-workflow:sha256:${createHash("sha256").update(source).digest("hex")}`,
						]
					: []),
			]);
			await expect(
				client.activateWorkflowImprovement(activation),
			).rejects.toMatchObject({ code: "CONFLICT" });
			expect(mocks.adoptSkillImprovementCopy).not.toHaveBeenCalled();
		},
	);

	it("keeps certification reads scoped to organization and environment", async () => {
		mocks.getSkillRun.mockResolvedValue(undefined);
		const context = createContext(vi.fn());
		const client = createRouterClient(skillsContractRouter, { context });
		await expect(
			client.activateWorkflowImprovement({
				id: proposal.id,
				certificationRunId: RUN.id,
				reason: "foreign run",
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(mocks.getSkillRun).toHaveBeenCalledWith(
			context.db,
			RUN.id,
			"org-1",
			"development",
		);
		expect(mocks.adoptSkillImprovementCopy).not.toHaveBeenCalled();
	});

	it("requires explicit certification from an authorized API-key caller", async () => {
		mocks.getSkillRun.mockResolvedValue({
			...certifiedRun,
			result: { status: "completed" },
		});
		await expect(
			workflowClient().activateWorkflowImprovement(activation),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(mocks.adoptSkillImprovementCopy).not.toHaveBeenCalled();
	});

	it("persists and reports activation with its certification run", async () => {
		const rows: Record<string, Record<string, unknown>> = {
			[proposal.id]: proposal,
			[baseline.id]: { ...baseline, content: "# Baseline", tags: [] },
		};
		mocks.getSkillEntry.mockImplementation(
			async (_db, id: string) => rows[id] ?? null,
		);
		mocks.adoptSkillImprovementCopy.mockImplementation(async (_db, params) => {
			rows[baseline.id] = { ...rows[baseline.id], ...params.baselineUpdates };
			rows[proposal.id] = { ...rows[proposal.id], ...params.proposalUpdates };
			return true;
		});
		const client = workflowClient();
		const pending = await client.inspectWorkflowImprovement({
			id: proposal.id,
		});
		expect(pending.governance).toMatchObject({
			state: "pending_activation",
			certificationRunId: null,
			certificationPassed: false,
			candidateWorkflowSha256: `sha256:${createHash("sha256").update(proposal.files["scripts/workflow.ts"]).digest("hex")}`,
		});
		const result = await client.activateWorkflowImprovement(activation);
		expect(result.baseline.revision).toBe(2);
		expect(result.proposal).toMatchObject({
			lifecycleState: "archived",
			improvementAdoption: {
				activatedIntoRevision: 2,
				certificationRunId: RUN.id,
				adoptedAt: expect.any(String),
				reason: activation.reason,
			},
		});
		const inspected = await client.inspectWorkflowImprovement({
			id: proposal.id,
		});
		expect(inspected.governance).toEqual(result.governance);
	});

	it("quarantines the proposal and records the reason on its new revision", async () => {
		let current = { ...proposal, revisionReasoning: "Original draft reason" };
		mocks.getSkillEntry.mockImplementation(async () => current);
		mocks.updateSkillEntry.mockImplementation(async (_db, _id, patch) => {
			current = { ...current, ...patch };
		});
		const client = workflowClient();
		const { entry } = await client.quarantineWorkshop({
			id: proposal.id,
			reason: "The draft can send duplicate notifications",
		});
		expect(entry).toMatchObject({
			id: proposal.id,
			lifecycleState: "stale",
			revision: proposal.revision + 1,
			revisionReasoning:
				"Original draft reason\nQuarantined Skill Workshop proposal: The draft can send duplicate notifications",
		});
	});

	it("rejects an improvement in one step and returns its removed id", async () => {
		mocks.removeSkillImprovementCopy.mockResolvedValue(true);
		const client = workflowClient();
		expect(
			await client.rejectWorkshop({
				id: proposal.id,
				reason: "Keep the original",
			}),
		).toEqual({ entry: null, removedId: proposal.id });
		expect(mocks.removeSkillImprovementCopy).toHaveBeenCalledWith(
			expect.anything(),
			{
				organizationId: "org-1",
				id: proposal.id,
				reason: "Rejected: Keep the original",
			},
		);
		expect(mocks.updateSkillEntry).not.toHaveBeenCalled();
	});

	it("reports protected improvements without archiving or deleting them", async () => {
		mocks.removeSkillImprovementCopy.mockResolvedValue(false);
		const client = workflowClient();
		await expect(
			client.rejectWorkshop({ id: proposal.id, reason: "Keep the original" }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(mocks.updateSkillEntry).not.toHaveBeenCalled();
	});

	it("still refuses when the baseline moved after the proposal", async () => {
		mocks.getSkillEntry.mockImplementation(async (_db, id: string) =>
			id === proposal.id ? proposal : { ...baseline, revision: 2 },
		);
		const client = workflowClient();

		await expect(
			client.activateWorkflowImprovement({
				id: proposal.id,
				certificationRunId: RUN.id,
				reason: "agent activation",
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
	});
});

describe("skill workflow control epoch fencing", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.getSkillRun.mockResolvedValue(RUN);
		mocks.listRunArtifacts.mockResolvedValue([]);
		mocks.listRunArtifactsPage.mockResolvedValue([]);
		mocks.requestRunAbort.mockResolvedValue({ requested: true });
	});

	const retirement = {
		runId: RUN.id,
		restartId: "original-restart",
		reason: "Retire the old run.",
		from: { name: "finish", count: 1, type: "do" as const },
	};

	it("forwards epoch-bound retirement without reopening the submission", async () => {
		const fetch = runtimeFetch({
			runId: RUN.id,
			status: "canceled",
			executionEpoch: RUN.executionEpoch,
			restartId: retirement.restartId,
			restartRetired: true,
		});
		await expect(
			workflowClient(fetch).retireUnstartedWorkflow(retirement),
		).resolves.toMatchObject({ status: "canceled", restartRetired: true });
		const [url, init] = fetch.mock.calls[0]!;
		expect(url).toContain("/retire-unstarted-restart");
		expect(JSON.parse(String(init.body))).toMatchObject({
			retireUnstarted: true,
			expectedExecutionEpoch: RUN.executionEpoch,
			restartId: retirement.restartId,
		});
		expect(mocks.restartTediSubmissionAttempt).not.toHaveBeenCalled();
	});

	it.each([
		{
			name: "unconfirmed retirement",
			body: {
				runId: RUN.id,
				status: "queued",
				executionEpoch: RUN.executionEpoch,
			},
			status: 200,
			code: "CONFLICT",
		},
		{
			name: "an older runtime",
			body: { error: "unknown retirement action" },
			status: 404,
			code: "NOT_FOUND",
		},
	])(
		"never falls back to restart after refusal from $name",
		async ({ body, status, code }) => {
			const fetch = runtimeFetch(body, status);
			await expect(
				workflowClient(fetch).retireUnstartedWorkflow(retirement),
			).rejects.toMatchObject({ code });
			expect(fetch).toHaveBeenCalledOnce();
			expect(fetch.mock.calls[0]![0]).toContain("/retire-unstarted-restart");
			expect(mocks.restartTediSubmissionAttempt).not.toHaveBeenCalled();
			expect(mocks.settleTediSubmission).not.toHaveBeenCalled();
		},
	);

	it("rejects a retirement request that includes a restart mode", async () => {
		const fetch = vi.fn();
		const invalid = { ...retirement, retireUnstarted: false };
		await expect(
			workflowClient(fetch).retireUnstartedWorkflow(invalid),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(fetch).not.toHaveBeenCalled();
	});

	it("scopes pause to the run and its execution epoch", async () => {
		const fetch = runtimeFetch({
			runId: RUN.id,
			status: "paused",
			executionEpoch: RUN.executionEpoch,
		});
		const context = createContext(fetch);
		const client = createRouterClient(skillsContractRouter, { context });

		await expect(
			client.pauseWorkflow({ runId: RUN.id }),
		).resolves.toMatchObject({
			runId: RUN.id,
			status: "paused",
			executionEpoch: RUN.executionEpoch,
		});
		expect(mocks.getSkillRun).toHaveBeenCalledWith(
			context.db,
			RUN.id,
			"org-1",
			"development",
		);
		expect(fetch).toHaveBeenCalledTimes(1);
		const [, init] = fetch.mock.calls[0]!;
		expect(JSON.parse(String(init.body))).toMatchObject({
			runId: RUN.id,
			workflowInstanceId: RUN.workflowInstanceId,
			expectedExecutionEpoch: RUN.executionEpoch,
		});
	});

	it("projects a runtime epoch mismatch as an actionable API conflict", async () => {
		const fetch = runtimeFetch(
			{
				error: "WORKFLOW_EXECUTION_EPOCH_CONFLICT",
				message: "expected epoch 6 but current epoch is 7",
			},
			409,
		);
		const client = workflowClient(fetch);

		await expect(
			client.resumeWorkflow({ runId: RUN.id }),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message:
				"WORKFLOW_EXECUTION_EPOCH_CONFLICT: expected epoch 6 but current epoch is 7",
		});
		const [, init] = fetch.mock.calls[0]!;
		expect(JSON.parse(String(init.body))).toMatchObject({
			expectedExecutionEpoch: RUN.executionEpoch,
		});
	});

	it("acknowledges a durably recorded cancel as stopping when the runtime is unavailable", async () => {
		const fetch = runtimeFetch(
			{
				error: "WORKFLOW_RUNTIME_UNAVAILABLE",
				message: "temporary runtime outage",
			},
			503,
		);
		const context = createContext(fetch);
		const client = createRouterClient(skillsContractRouter, { context });

		await expect(
			client.runWorkflowCancel({
				runId: RUN.id,
				confirmDestructive: true,
				reason: "cancel runtime outage fixture",
			}),
		).resolves.toEqual({
			runId: RUN.id,
			status: "running",
			engine: null,
			cancellation: { state: "stopping", durable: true },
		});
		expect(mocks.requestRunAbort).toHaveBeenCalledWith(context.db, {
			runId: RUN.id,
			organizationId: "org-1",
			reason: "skill workflow cancel requested by operator",
		});
		expect(mocks.getSkillRun).toHaveBeenCalledTimes(2);
	});

	it("returns a terminal outcome that wins the race with a failed cancel RPC", async () => {
		const terminalRun: SkillRun = {
			...RUN,
			status: "completed",
			completedAt: "2026-07-12T17:00:00.000Z",
		};
		mocks.getSkillRun
			.mockResolvedValueOnce(RUN)
			.mockResolvedValueOnce(terminalRun);
		const fetch = runtimeFetch(
			{
				error: "WORKFLOW_RUNTIME_UNAVAILABLE",
				message: "temporary runtime outage",
			},
			503,
		);
		const context = createContext(fetch);
		const client = createRouterClient(skillsContractRouter, { context });

		await expect(
			client.runWorkflowCancel({
				runId: RUN.id,
				confirmDestructive: true,
				reason: "cancel terminal race fixture",
			}),
		).resolves.toEqual({ runId: RUN.id, status: "completed", engine: null });
		expect(mocks.settleTediSubmission).toHaveBeenCalledWith(context.db, {
			runId: RUN.id,
			organizationId: "org-1",
			outcome: "settled",
			expectedWorkflowExecutionEpoch: RUN.executionEpoch,
		});
	});

	it("keeps a runtime lifecycle conflict actionable after recording abort intent", async () => {
		const fetch = runtimeFetch(
			{
				error: "WORKFLOW_EXECUTION_EPOCH_CONFLICT",
				message: "expected epoch 6 but current epoch is 7",
			},
			409,
		);
		const client = workflowClient(fetch);

		await expect(
			client.runWorkflowCancel({
				runId: RUN.id,
				confirmDestructive: true,
				reason: "cancel epoch fixture",
			}),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message:
				"WORKFLOW_EXECUTION_EPOCH_CONFLICT: expected epoch 6 but current epoch is 7",
		});
	});

	it("does not settle an admission marker when runtime status echoes failed", async () => {
		const admissionPendingRun: SkillRun = {
			...RUN,
			status: "failed",
			error: "WORKFLOW_ADMISSION_PENDING: workflow create not yet observed",
			costSummary: {
				schemaVersion: 1,
				steps: 0,
				attempts: 0,
				retries: 0,
				toolCalls: 0,
				toolCallsByNamespace: {},
				stepDurationMs: 0,
				wallMs: null,
			},
		};
		mocks.getSkillRun.mockResolvedValue(admissionPendingRun);
		const fetch = runtimeFetch({
			status: "failed",
			error: admissionPendingRun.error,
			executionEpoch: admissionPendingRun.executionEpoch,
			engine: { status: "errored" },
		});
		const client = workflowClient(fetch);

		await expect(
			client.runWorkflowStatus({ runId: admissionPendingRun.id }),
		).resolves.toMatchObject({
			id: admissionPendingRun.id,
			status: "failed",
			error: admissionPendingRun.error,
		});

		expect(fetch).toHaveBeenCalledTimes(1);
		expect(mocks.settleTediSubmission).not.toHaveBeenCalled();
		expect(mocks.recordTediSubmissionStarted).not.toHaveBeenCalled();
		expect(mocks.restartTediSubmissionAttempt).not.toHaveBeenCalled();
	});

	it("never re-exposes result, cost, or engine output for a retired run", async () => {
		const retiredRun: SkillRun = {
			...RUN,
			status: "completed",
			workflowRetiredAt: "2026-07-12T00:02:00.000Z",
			error: "REVOKED: privacy cleanup",
			result: { secret: "must not survive revoke" },
			costSummary: {
				schemaVersion: 1,
				steps: 1,
				attempts: 1,
				retries: 0,
				toolCalls: 1,
				toolCallsByNamespace: { source: 1 },
				stepDurationMs: 12,
				wallMs: 20,
			},
		};
		mocks.getSkillRun.mockResolvedValue(retiredRun);
		const fetch = runtimeFetch({
			status: "completed",
			result: retiredRun.result,
			engine: { status: "complete", output: retiredRun.result },
		});
		const client = workflowClient(fetch);

		await expect(
			client.runWorkflowStatus({ runId: retiredRun.id }),
		).resolves.toMatchObject({
			id: retiredRun.id,
			status: "completed",
			result: null,
			costSummary: null,
			engine: null,
		});
		expect(fetch).not.toHaveBeenCalled();
		expect(mocks.settleTediSubmission).not.toHaveBeenCalled();
	});
});

describe("skill workflow inspection reconciliation", () => {
	it("returns the engine-reconciled run instead of a stale stored status", async () => {
		const completed = {
			...RUN,
			status: "completed" as const,
			result: { certification: { status: "passed" } },
			completedAt: "2026-07-12T00:00:03.000Z",
		};
		mocks.getSkillRun
			.mockResolvedValueOnce(RUN)
			.mockResolvedValueOnce(completed)
			.mockResolvedValue(completed);
		mocks.listRunArtifacts.mockResolvedValue([]);
		const fetch = runtimeFetch({
			runId: RUN.id,
			status: "completed",
			result: completed.result,
			completedAt: completed.completedAt,
			executionEpoch: RUN.executionEpoch,
			engine: { status: "complete" },
		});
		const client = workflowClient(fetch);

		const inspection = await client.inspectWorkflowRun({ runId: RUN.id });

		expect(inspection.run).toMatchObject({
			id: RUN.id,
			status: "completed",
			result: completed.result,
			engine: { status: "complete" },
		});
		expect(fetch).toHaveBeenCalledTimes(1);
	});
});

describe("skill run failure alert work item", () => {
	const sourceIntentId = `skill-run-failed:${RUN.skillId}`;
	const completedAt = "2026-07-12T03:00:00.000Z";
	const failure = "NetworkError: runtime unavailable";

	async function observeStatus(body: object) {
		const pending: Promise<unknown>[] = [];
		await workflowClient(
			runtimeFetch({ executionEpoch: RUN.executionEpoch, ...body }),
			pending,
		).runWorkflowStatus({ runId: RUN.id });
		await Promise.all(pending);
	}

	beforeEach(() => {
		vi.clearAllMocks();
		mocks.getSkillRun.mockResolvedValue(RUN);
		mocks.createWorkItem.mockResolvedValue({ id: "wi-alert-1" });
		mocks.getWorkItemBySourceIntentId.mockResolvedValue(null);
		mocks.listWorkItems.mockResolvedValue({ data: [], total: 0 });
		mocks.getOrganizationById.mockResolvedValue({ id: "org-1", slug: "acme" });
	});

	it.each(["running", "failed"] as const)(
		"creates an incident for a stored %s run",
		async (status) => {
			mocks.getSkillRun.mockResolvedValue({
				...RUN,
				status,
				error: status === "failed" ? failure : null,
			});
			await observeStatus({
				status: "failed",
				error: status === "running" ? failure : undefined,
				completedAt,
				engine: { status: "errored" },
			});
			expect(mocks.createWorkItem).toHaveBeenCalledExactlyOnceWith(
				expect.anything(),
				expect.objectContaining({
					orgId: RUN.organizationId,
					sourceIntentId,
					workKind: "incident",
					workClass: "incident",
					priority: "high",
					accountableOwnerId: RUN.tediId,
					purposeExceptionExpiresAt: "2026-07-19T03:00:00.000Z",
					metadata: expect.objectContaining({
						skillRunId: RUN.id,
						errorPreview: failure,
					}),
				}),
			);
		},
	);

	it("reuses the per-skill alert for a different run and failure class", async () => {
		mocks.getWorkItemBySourceIntentId.mockResolvedValue({ id: "wi-alert-1" });
		mocks.getSkillRun.mockResolvedValue({ ...RUN, id: "another-run" });
		await observeStatus({
			status: "failed",
			error: "NonRetryableError: refused",
			completedAt,
		});
		expect(mocks.getWorkItemBySourceIntentId).toHaveBeenCalledWith(
			expect.anything(),
			{ orgId: RUN.organizationId, sourceIntentId },
		);
		expect(mocks.createWorkItem).not.toHaveBeenCalled();
	});

	it("skips alerts for intentionally failing conformance fixtures", async () => {
		mocks.getSkillRun.mockResolvedValue({
			...RUN,
			skillSlug: "workflow-kitchen-sink",
		});
		await observeStatus({ status: "failed", error: failure, completedAt });
		expect(mocks.createWorkItem).not.toHaveBeenCalled();
	});

	it("keeps status reconciliation available when an alert write fails", async () => {
		mocks.createWorkItem.mockRejectedValue(new Error("d1 unavailable"));
		await observeStatus({ status: "failed", error: failure, completedAt });
		expect(mocks.createWorkItem).toHaveBeenCalledOnce();
	});

	it("leaves an existing incident open after a later successful run", async () => {
		mocks.listWorkItems.mockResolvedValue({
			data: [
				{
					id: "wi-alert-1",
					status: "todo",
					ownerType: "system",
					ownerId: "skills",
					updatedAt: completedAt,
					provenance: { source: "skills.reconcile.skillRunFailed" },
					metadata: { lastFailedAt: completedAt },
				},
			],
			total: 1,
		});
		await observeStatus({
			status: "completed",
			completedAt: "2026-07-13T03:00:00.000Z",
			engine: { status: "complete" },
		});
		expect(mocks.updateWorkItem).not.toHaveBeenCalled();
	});
});

describe("skill workflow history repair", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.listRunArtifacts.mockResolvedValue([]);
	});

	it("reconciles a terminal-looking row with an open restart intent", async () => {
		const stale: SkillRun = {
			...RUN,
			status: "completed",
			restartRequestedAt: "2026-07-12T00:03:00.000Z",
			restartCommandId: "restart-8",
			result: { stale: true },
			completedAt: "2026-07-12T00:02:00.000Z",
		};
		const repaired: SkillRun = { ...RUN, executionEpoch: 8, status: "queued" };
		mocks.listSkillRunsForOrg.mockResolvedValue([
			{ ...stale, hasResult: true, hasError: false },
		]);
		const failedEpoch = {
			executionEpoch: 7,
			status: "failed",
			startedAt: "2026-07-12T00:00:00.000Z",
			completedAt: "2026-07-12T00:02:00.000Z",
			error: "Write timed out",
			failedStep: "write-ledger",
		};
		mocks.listWorkflowRunEpochEvidence.mockResolvedValueOnce(
			new Map([
				[
					RUN.id,
					{
						executionEpoch: 8,
						previousEpochs: [failedEpoch],
						failedStep: null,
					},
				],
			]),
		);
		mocks.getSkillRun
			.mockResolvedValueOnce(stale)
			.mockResolvedValueOnce(repaired);
		const fetch = runtimeFetch({
			status: "queued",
			executionEpoch: 8,
			restartId: "restart-8",
			engine: { status: "queued" },
		});
		const client = workflowClient(fetch);

		await expect(client.runWorkflowHistory({})).resolves.toEqual({
			runs: [
				expect.objectContaining({
					id: RUN.id,
					executionEpoch: 8,
					status: "queued",
					restartRequestedAt: null,
					completedAt: null,
					hasResult: false,
					previousEpochs: [failedEpoch],
				}),
			],
		});
		expect(fetch).toHaveBeenCalledOnce();
		expect(mocks.restartTediSubmissionAttempt).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ restartId: "restart-8", executionEpoch: 8 }),
		);
	});

	it("keeps internal columns out of the filtered run log", async () => {
		mocks.listSkillRunsForSkill.mockResolvedValue([
			{
				id: RUN.id,
				organizationId: RUN.organizationId,
				skillId: RUN.skillId,
				tediId: RUN.tediId,
				workflowInstanceId: RUN.workflowInstanceId,
				runtimeEnvironment: RUN.runtimeEnvironment,
				lastReconciledAt: null,
				executionEpoch: RUN.executionEpoch,
				status: "failed",
				params: { asin: "B0TEST" },
				capabilityManifest: { reliability: { parameter: "mode" } },
				hasResult: 0,
				hasError: 1,
			},
		]);
		const filters = {
			status: "failed" as const,
			trigger: "scheduled" as const,
			skillRevision: 3,
			startedAfter: "2026-07-11T00:00:00.000Z",
			offset: 50,
		};

		const { runs } = await workflowClient().runWorkflowHistory({
			skillId: RUN.skillId,
			...filters,
		});
		expect(mocks.listSkillRunsForSkill).toHaveBeenCalledWith(
			expect.anything(),
			RUN.organizationId,
			RUN.skillId,
			RUN.runtimeEnvironment,
			expect.objectContaining(filters),
		);
		expect(runs).toHaveLength(1);
		// MCP rejects extra keys on the entire history response.
		expect(SkillRunSummarySchema.strict().parse(runs[0])).toMatchObject({
			id: RUN.id,
			hasResult: false,
			hasError: true,
		});
	});
});

describe("skill workflow retry candidates", () => {
	it("returns the current failed run with an epoch-bound restart identity", async () => {
		const failed = {
			...RUN,
			status: "failed" as const,
			error: "boom",
			completedAt: "2026-07-12T00:02:00.000Z",
		};
		mocks.listSkillWorkflowRetryCandidateRuns.mockResolvedValue([
			{
				...failed,
				hasResult: 0,
				hasError: 1,
				outcome: null,
				workItemId: null,
			},
		]);
		mocks.getSkillRun.mockResolvedValue(failed);
		const fetch = runtimeFetch({
			status: "failed",
			executionEpoch: RUN.executionEpoch,
			completedAt: failed.completedAt,
			engine: { status: "failed" },
		});
		const client = workflowClient(fetch);

		await expect(
			client.listWorkflowRetryCandidates({ limit: 50 }),
		).resolves.toEqual({
			candidates: [
				{
					runId: RUN.id,
					tediId: RUN.tediId,
					skillId: RUN.skillId,
					skillSlug: RUN.skillSlug,
					status: "failed",
					executionEpoch: RUN.executionEpoch,
					restartId: `activity:${RUN.id}:${RUN.executionEpoch}`,
					failedAt: failed.completedAt,
					error: "boom",
				},
			],
		});
		expect(mocks.listSkillWorkflowRetryCandidateRuns).toHaveBeenCalledWith(
			expect.anything(),
			"org-1",
			"development",
			50,
		);
	});
});

describe("skill workflow revoke retirement fence", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.getSkillRun.mockResolvedValue({ ...RUN, status: "completed" });
		mocks.listRunArtifacts.mockResolvedValue([]);
		mocks.deleteRunArtifacts.mockResolvedValue(0);
		mocks.deleteFactsByRunId.mockResolvedValue(0);
		mocks.retireSkillRunForRevocation.mockResolvedValue(true);
	});

	it.each([
		["active", { ...RUN, status: "running" as const }],
		[
			"admission-ambiguous",
			{
				...RUN,
				status: "failed" as const,
				error: "WORKFLOW_ADMISSION_PENDING: create result unknown",
			},
		],
		[
			"restart-ambiguous",
			{
				...RUN,
				status: "completed" as const,
				restartRequestedAt: "2026-07-12T00:01:00.000Z",
				restartCommandId: "restart-1",
			},
		],
	])("rejects %s rows before any destructive work", async (_name, run) => {
		mocks.getSkillRun.mockResolvedValue(run);
		const fetch = vi.fn();
		const client = workflowClient(fetch);

		await expect(
			client.revokeSkillRun({ runId: run.id, reason: "cleanup" }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(fetch).not.toHaveBeenCalled();
		expect(mocks.retireSkillRunForRevocation).not.toHaveBeenCalled();
		expect(mocks.deleteRunArtifacts).not.toHaveBeenCalled();
		expect(mocks.deleteFactsByRunId).not.toHaveBeenCalled();
	});

	it("requires a raw terminal Cloudflare engine snapshot", async () => {
		const fetch = runtimeFetch({
			status: "completed",
			executionEpoch: RUN.executionEpoch,
			engine: { status: "running" },
		});
		const client = workflowClient(fetch);

		await expect(
			client.revokeSkillRun({ runId: RUN.id, reason: "cleanup" }),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringContaining("WORKFLOW_ENGINE_NOT_TERMINAL"),
		});
		expect(mocks.retireSkillRunForRevocation).not.toHaveBeenCalled();
		expect(mocks.deleteRunArtifacts).not.toHaveBeenCalled();
	});

	it("retires a terminal run before deleting any sourced state", async () => {
		const order: string[] = [];
		mocks.retireSkillRunForRevocation.mockImplementation(async () => {
			order.push("retire");
			return true;
		});
		mocks.deleteRunArtifacts.mockImplementation(async () => {
			order.push("delete-artifacts");
			return 2;
		});
		mocks.deleteFactsByRunId.mockImplementation(async () => {
			order.push("delete-facts");
			return 3;
		});
		const fetch = runtimeFetch({
			status: "completed",
			executionEpoch: RUN.executionEpoch,
			engine: { status: "complete" },
		});
		const context = createContext(fetch);
		const client = createRouterClient(skillsContractRouter, { context });

		await expect(
			client.revokeSkillRun({ runId: RUN.id, reason: "cleanup" }),
		).resolves.toMatchObject({
			revoked: true,
			artifactsDeleted: 2,
			factsDeleted: 3,
		});
		expect(order).toEqual(["retire", "delete-artifacts", "delete-facts"]);
		expect(mocks.retireSkillRunForRevocation).toHaveBeenCalledWith(context.db, {
			runId: RUN.id,
			organizationId: "org-1",
			runtimeEnvironment: "development",
			expectedExecutionEpoch: RUN.executionEpoch,
			reason: "cleanup",
		});
	});

	it("allows a terminal operator-aborted instance to be revoked", async () => {
		mocks.getSkillRun.mockResolvedValue({
			...RUN,
			status: "canceled",
			workflowRetiredAt: "2026-07-12T00:01:00.000Z",
		});
		const fetch = vi.fn();
		const client = workflowClient(fetch);

		await expect(
			client.revokeSkillRun({ runId: RUN.id, reason: "cleanup" }),
		).resolves.toMatchObject({ revoked: true });
		expect(fetch).not.toHaveBeenCalled();
		expect(mocks.retireSkillRunForRevocation).toHaveBeenCalledOnce();
		expect(mocks.deleteRunArtifacts).toHaveBeenCalledOnce();
	});

	it("repairs partial cleanup after a durable revoke claim", async () => {
		const claimed = {
			...RUN,
			status: "completed" as const,
			error: "REVOKED: cleanup",
			workflowRetiredAt: "2026-07-12T00:01:00.000Z",
		};
		mocks.getSkillRun.mockResolvedValue(claimed);
		mocks.retireSkillRunForRevocation.mockResolvedValue(false);
		const fetch = vi.fn();
		const client = workflowClient(fetch);

		await expect(
			client.revokeSkillRun({ runId: RUN.id, reason: "cleanup" }),
		).resolves.toMatchObject({ revoked: true, reason: "cleanup" });
		expect(fetch).not.toHaveBeenCalled();
		expect(mocks.retireSkillRunForRevocation).not.toHaveBeenCalled();
		expect(mocks.deleteRunArtifacts).toHaveBeenCalledOnce();
		expect(mocks.deleteFactsByRunId).toHaveBeenCalledOnce();
	});

	it("refuses to rewrite the audit reason on a claimed cleanup retry", async () => {
		const claimed = {
			...RUN,
			status: "completed" as const,
			error: "REVOKED: original reason",
			workflowRetiredAt: "2026-07-12T00:01:00.000Z",
		};
		mocks.getSkillRun.mockResolvedValue(claimed);
		mocks.retireSkillRunForRevocation.mockResolvedValue(false);
		const fetch = vi.fn();
		const client = workflowClient(fetch);

		await expect(
			client.revokeSkillRun({ runId: RUN.id, reason: "different reason" }),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringContaining("different audit reason"),
		});
		expect(mocks.deleteRunArtifacts).not.toHaveBeenCalled();
		expect(mocks.deleteFactsByRunId).not.toHaveBeenCalled();
		expect(fetch).not.toHaveBeenCalled();
	});
});
