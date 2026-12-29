import { createRouterClient } from "@orpc/server";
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
	listSkillRunsByIds: vi.fn(),
	listSkillRunsForOrg: vi.fn(),
	listSkillRunsForSkill: vi.fn(),
	listWorkflowRunEpochEvidence: vi.fn(),
	listSkillWorkflowRetryCandidateRuns: vi.fn(),
	listRunArtifacts: vi.fn(),
	listRunArtifactsPage: vi.fn(async () => []),
	recordTediSubmissionStarted: vi.fn(),
	requestRunAbort: vi.fn(),
	retireSkillRunForRevocation: vi.fn(),
	restartTediSubmissionAttempt: vi.fn(),
	settleTediSubmission: vi.fn(),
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

vi.mock("@tedix/db/queries/skill-runs/reports", () => ({
	getSkillRun: mocks.getSkillRun,
	listSkillRunSnapshotsForSkill: vi.fn(),
}));
vi.mock("@tedix/db/queries/skill-runs/list", () => ({
	listSkillRunsByIds: mocks.listSkillRunsByIds,
	listSkillRunsForOrg: mocks.listSkillRunsForOrg,
	listSkillRunsForSkill: mocks.listSkillRunsForSkill,
	listSkillRunsForTedi: vi.fn(),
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
	listRunOperationalArtifacts: vi.fn(async () => []),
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
	"@tedix/db/queries/work-items/work-item-reads",
	async (importOriginal) => ({
		...(await importOriginal<
			typeof import("@tedix/db/queries/work-items/work-item-reads")
		>()),
		getWorkItemBySourceIntentId: mocks.getWorkItemBySourceIntentId,
	}),
);

vi.mock(
	"@tedix/db/queries/cognitive/skill-lookups",
	async (importOriginal) => ({
		...(await importOriginal<
			typeof import("@tedix/db/queries/cognitive/skill-lookups")
		>()),
		getSkillEntry: mocks.getSkillEntry,
	}),
);
vi.mock("@tedix/db/queries/cognitive/skill-crud", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@tedix/db/queries/cognitive/skill-crud")
	>()),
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

vi.mock("@tedix/db/queries/organizations/records", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@tedix/db/queries/organizations/records")
	>()),
	getOrganizationById: mocks.getOrganizationById,
}));

import { workflowCertificationPassed } from "./skill-workflow-improvement-checks";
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

beforeEach(() => {
	vi.resetAllMocks();
	mocks.getSkillRun.mockResolvedValue(RUN);
	mocks.listSkillRunsByIds.mockResolvedValue([]);
	mocks.listRunArtifacts.mockResolvedValue([]);
	mocks.listWorkflowRunEpochEvidence.mockResolvedValue(new Map());
});

function workflowClient({
	fetch = vi.fn(),
	scopes = ["tedis:read", "tedis:write"],
	waitUntilPromises,
}: {
	fetch?: ReturnType<typeof vi.fn>;
	scopes?: string[];
	waitUntilPromises?: Promise<unknown>[];
} = {}) {
	const context: BaseContext = {
		apiKey: {
			id: "api-key-1",
			name: "test",
			organizationId: RUN.organizationId,
			scopes,
		},
		authType: "apikey",
		db: {} as BaseContext["db"],
		env: {
			ENVIRONMENT: RUN.runtimeEnvironment,
			SKILL_RUNTIME: { fetch },
		} as unknown as CloudflareEnv,
		headers: new Headers(),
		organizationId: RUN.organizationId,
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
	return createRouterClient(skillsContractRouter, { context });
}

function runtimeFetch(body: object, status = 200) {
	return vi.fn<(url: string, init: RequestInit) => Promise<Response>>(
		async () =>
			Response.json(
				{ executionEpoch: RUN.executionEpoch, ...body },
				{ status },
			),
	);
}

const certificationStep = "epochs/0/steps/x:gather/1/attempts";
const failedCertificationCall = {
	path: `${certificationStep}/1/calls/run/1.json`,
	outcome: "failure" as const,
};

it.each([
	["a later retry of the same step", `${certificationStep}/2.json`, true],
	["the failed attempt itself", `${certificationStep}/1.json`, false],
	["an unrelated step", "epochs/0/steps/x:other/2/attempts/2.json", false],
] as const)(
	"evaluates a failed call followed by success from %s",
	(_name, path, passed) => {
		expect(
			workflowCertificationPassed({ certification: { passed: true } }, [
				failedCertificationCall,
				{ path, outcome: "success" },
			]),
		).toBe(passed);
	},
);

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
	const baseline = {
		id: RUN.skillId,
		organizationId: RUN.organizationId,
		revision: 1,
		content: "# Baseline",
		tags: [],
	};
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
		mocks.getSkillEntry.mockImplementation(async (_db, id: string) =>
			id === proposal.id ? proposal : id === baseline.id ? baseline : null,
		);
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

	function editableProposal() {
		let current = { ...proposal };
		mocks.getSkillEntry.mockImplementation(async (_db, id: string) =>
			id === proposal.id ? current : id === baseline.id ? baseline : null,
		);
		mocks.updateSkillEntry.mockImplementation(async (_db, _id, patch) => {
			current = { ...current, ...patch };
		});
	}

	it.each([
		{
			files: { "scripts/workflow.ts": "export default { changed: true }" },
			tags: ["custom", "baseline-run:forged", "candidate-workflow:forged"],
		},
		{ content: "# Revised instructions" },
	])(
		"invalidates old certification after revising a proposal: %j",
		async (patch) => {
			editableProposal();
			const client = workflowClient();
			const { entry } = await client.reviseWorkshop({
				id: proposal.id,
				...patch,
			});
			if (patch.tags) {
				expect(entry.tags).toContain("baseline-run:observed-run");
				expect(entry.tags).not.toContain("candidate-workflow:forged");
			}
			await expect(
				client.activateWorkflowImprovement(activation),
			).rejects.toMatchObject({ code: "CONFLICT" });
			expect(mocks.adoptSkillImprovementCopy).not.toHaveBeenCalled();
		},
	);

	it("keeps certification reads scoped to organization and environment", async () => {
		mocks.getSkillRun.mockResolvedValue(undefined);
		await expect(
			workflowClient().activateWorkflowImprovement(activation),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(mocks.getSkillRun).toHaveBeenCalledWith(
			expect.anything(),
			RUN.id,
			RUN.organizationId,
			RUN.runtimeEnvironment,
		);
		expect(mocks.adoptSkillImprovementCopy).not.toHaveBeenCalled();
	});

	it("requires write scope even with passing certification", async () => {
		await expect(
			workflowClient({ scopes: ["tedis:read"] }).activateWorkflowImprovement(
				activation,
			),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(mocks.getSkillRun).not.toHaveBeenCalled();
		expect(mocks.adoptSkillImprovementCopy).not.toHaveBeenCalled();
	});

	it.each([
		["completion without certification", { status: "completed" }, []],
		["explicit failure", { certification: { passed: false } }, []],
		[
			"self-attestation after a failed tool call",
			certifiedRun.result,
			[failedCertificationCall],
		],
	] as const)(
		"refuses activation with %s",
		async (_name, result, artifacts) => {
			mocks.getSkillRun.mockResolvedValue({ ...certifiedRun, result });
			mocks.listRunArtifacts.mockResolvedValue(artifacts);
			await expect(
				workflowClient().activateWorkflowImprovement(activation),
			).rejects.toMatchObject({ code: "BAD_REQUEST" });
			expect(mocks.adoptSkillImprovementCopy).not.toHaveBeenCalled();
		},
	);

	it("persists and reports activation with its certification run", async () => {
		const rows: Record<string, Record<string, unknown>> = {
			[proposal.id]: proposal,
			[baseline.id]: baseline,
		};
		mocks.listRunArtifacts.mockResolvedValue([
			{ path: "outputs/x:gather.error.json", outcome: "failure" },
		]);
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
			candidateWorkflowSha256: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
		});
		const result = await client.activateWorkflowImprovement(activation);
		expect(result.baseline.revision).toBe(2);
		expect(result.proposal).toMatchObject({
			lifecycleState: "archived",
			improvementAdoption: {
				activatedIntoRevision: 2,
				certificationRunId: RUN.id,
				reason: activation.reason,
			},
		});
		const inspected = await client.inspectWorkflowImprovement({
			id: proposal.id,
		});
		expect(inspected.governance).toMatchObject({
			state: "activated",
			certificationRunId: RUN.id,
			certificationPassed: true,
		});
	});

	it("quarantines the proposal and records the reason on its new revision", async () => {
		editableProposal();
		const client = workflowClient();
		const reason = "The draft can send duplicate notifications";
		const { entry } = await client.quarantineWorkshop({
			id: proposal.id,
			reason,
		});
		expect(entry).toMatchObject({
			lifecycleState: "stale",
			revision: 2,
			revisionReasoning: expect.stringContaining(reason),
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
				reason: expect.stringContaining("Keep the original"),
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
		await expect(
			workflowClient().activateWorkflowImprovement(activation),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(mocks.adoptSkillImprovementCopy).not.toHaveBeenCalled();
	});
});

describe("skill workflow control epoch fencing", () => {
	const retirement = {
		runId: RUN.id,
		restartId: "original-restart",
		reason: "Retire the old run.",
		from: { name: "finish", count: 1, type: "do" as const },
	};
	const cancel = {
		runId: RUN.id,
		confirmDestructive: true,
		reason: "Cancel the run.",
	};
	const unavailable = () =>
		runtimeFetch({ error: "WORKFLOW_RUNTIME_UNAVAILABLE" }, 503);

	beforeEach(() => {
		mocks.requestRunAbort.mockResolvedValue({ requested: true });
	});

	it("forwards epoch-bound retirement without reopening the submission", async () => {
		const fetch = runtimeFetch({
			runId: RUN.id,
			status: "canceled",
			restartId: retirement.restartId,
			restartRetired: true,
		});
		await expect(
			workflowClient({ fetch }).retireUnstartedWorkflow(retirement),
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
				workflowClient({ fetch }).retireUnstartedWorkflow(retirement),
			).rejects.toMatchObject({ code });
			expect(fetch).toHaveBeenCalledOnce();
			expect(mocks.restartTediSubmissionAttempt).not.toHaveBeenCalled();
			expect(mocks.settleTediSubmission).not.toHaveBeenCalled();
		},
	);

	it("rejects a retirement request that includes a restart mode", async () => {
		const fetch = vi.fn();
		const invalid = { ...retirement, retireUnstarted: false };
		await expect(
			workflowClient({ fetch }).retireUnstartedWorkflow(invalid),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(fetch).not.toHaveBeenCalled();
	});

	it("scopes pause to the run and its execution epoch", async () => {
		const fetch = runtimeFetch({ status: "paused" });

		await expect(
			workflowClient({ fetch }).pauseWorkflow({ runId: RUN.id }),
		).resolves.toMatchObject({ status: "paused" });
		expect(mocks.getSkillRun).toHaveBeenCalledWith(
			expect.anything(),
			RUN.id,
			RUN.organizationId,
			RUN.runtimeEnvironment,
		);
		const [, init] = fetch.mock.calls[0]!;
		expect(JSON.parse(String(init.body))).toMatchObject({
			runId: RUN.id,
			workflowInstanceId: RUN.workflowInstanceId,
			expectedExecutionEpoch: RUN.executionEpoch,
		});
	});

	it.each(["resumeWorkflow", "runWorkflowCancel"] as const)(
		"keeps a runtime epoch mismatch actionable for %s",
		async (operation) => {
			const fetch = runtimeFetch(
				{
					error: "WORKFLOW_EXECUTION_EPOCH_CONFLICT",
					message: "expected epoch 6 but current epoch is 7",
				},
				409,
			);
			const client = workflowClient({ fetch });

			await expect(client[operation](cancel)).rejects.toMatchObject({
				code: "CONFLICT",
				message: expect.stringContaining("WORKFLOW_EXECUTION_EPOCH_CONFLICT"),
			});
			const [, init] = fetch.mock.calls[0]!;
			expect(JSON.parse(String(init.body))).toMatchObject({
				expectedExecutionEpoch: RUN.executionEpoch,
			});
		},
	);

	it("acknowledges a durably recorded cancel as stopping when the runtime is unavailable", async () => {
		const fetch = unavailable();

		await expect(
			workflowClient({ fetch }).runWorkflowCancel(cancel),
		).resolves.toMatchObject({
			status: "running",
			cancellation: { state: "stopping", durable: true },
		});
		expect(mocks.requestRunAbort).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				runId: RUN.id,
				organizationId: RUN.organizationId,
			}),
		);
		expect(mocks.requestRunAbort).toHaveBeenCalledBefore(fetch);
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
		await expect(
			workflowClient({ fetch: unavailable() }).runWorkflowCancel(cancel),
		).resolves.toEqual({ runId: RUN.id, status: "completed", engine: null });
		expect(mocks.settleTediSubmission).toHaveBeenCalledWith(expect.anything(), {
			runId: RUN.id,
			organizationId: RUN.organizationId,
			outcome: "settled",
			expectedWorkflowExecutionEpoch: RUN.executionEpoch,
		});
	});

	it("does not settle an admission marker when runtime status echoes failed", async () => {
		const admissionPendingRun: SkillRun = {
			...RUN,
			status: "failed",
			error: "WORKFLOW_ADMISSION_PENDING: workflow create not yet observed",
		};
		mocks.getSkillRun.mockResolvedValue(admissionPendingRun);
		const fetch = runtimeFetch({
			status: "failed",
			error: admissionPendingRun.error,
			engine: { status: "errored" },
		});
		await expect(
			workflowClient({ fetch }).runWorkflowStatus({ runId: RUN.id }),
		).resolves.toMatchObject({
			status: "failed",
			error: admissionPendingRun.error,
		});

		expect(fetch).toHaveBeenCalledOnce();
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
		await expect(
			workflowClient({ fetch }).runWorkflowStatus({ runId: RUN.id }),
		).resolves.toMatchObject({
			result: null,
			costSummary: null,
			engine: null,
		});
		expect(fetch).not.toHaveBeenCalled();
		expect(mocks.settleTediSubmission).not.toHaveBeenCalled();
	});
});

describe("skill workflow inspection reconciliation", () => {
	it("returns the reconciled run with billing figures withheld from readers without billing access", async () => {
		const note =
			"Proof: run settled charge USD 0.4177 provider cost (4,177 credits).";
		const completed = {
			...RUN,
			status: "completed" as const,
			result: { certification: { status: "passed" }, note },
			completedAt: "2026-07-12T00:00:03.000Z",
		};
		mocks.getSkillRun
			.mockResolvedValueOnce(RUN)
			.mockResolvedValueOnce(completed)
			.mockResolvedValue(completed);
		const fetch = runtimeFetch({
			status: "completed",
			completedAt: completed.completedAt,
			engine: { status: "complete", output: { note } },
		});
		const client = workflowClient({ fetch });
		const inspection = await client.inspectWorkflowRun({ runId: RUN.id });
		const status = await client.runWorkflowStatus({ runId: RUN.id });

		for (const run of [inspection.run, status]) {
			expect(run).toMatchObject({
				status: "completed",
				result: {
					certification: { status: "passed" },
					note: expect.stringContaining("[see "),
				},
				engine: {
					status: "complete",
					output: { note: expect.stringContaining("[see ") },
				},
			});
			expect(JSON.stringify(run)).not.toMatch(/0\.4177|4,177/);
		}
		expect(completed.result.note).toBe(note);
		expect(mocks.listRunArtifactsPage).toHaveBeenLastCalledWith(
			expect.anything(),
			{ organizationId: RUN.organizationId },
			RUN.id,
			expect.objectContaining({ inlineContent: "operational" }),
		);
	});
});

describe("skill run failure alert work item", () => {
	const sourceIntentId = `skill-run-failed:${RUN.skillId}`;
	const completedAt = "2026-07-12T03:00:00.000Z";
	const failure = "NetworkError: runtime unavailable";

	async function observeFailure(
		error: string | null = failure,
		runId = RUN.id,
	) {
		const pending: Promise<unknown>[] = [];
		const status = await workflowClient({
			fetch: runtimeFetch({ status: "failed", completedAt, error }),
			waitUntilPromises: pending,
		}).runWorkflowStatus({ runId });
		await Promise.all(pending);
		return status;
	}

	beforeEach(() => {
		mocks.createWorkItem.mockResolvedValue({ id: "wi-alert-1" });
		mocks.getWorkItemBySourceIntentId.mockResolvedValue(null);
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
			await observeFailure(status === "running" ? failure : null);
			expect(mocks.createWorkItem).toHaveBeenCalledExactlyOnceWith(
				expect.anything(),
				expect.objectContaining({
					orgId: RUN.organizationId,
					sourceIntentId,
					workClass: "incident",
					accountableOwnerId: RUN.tediId,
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
		const nextRun = "another-run";
		mocks.getSkillRun.mockResolvedValue({ ...RUN, id: nextRun });
		await observeFailure("NonRetryableError: refused", nextRun);
		expect(mocks.getWorkItemBySourceIntentId).toHaveBeenCalledWith(
			expect.anything(),
			{ orgId: RUN.organizationId, sourceIntentId },
		);
		expect(mocks.createWorkItem).not.toHaveBeenCalled();
	});

	it.each([
		[
			"the alert was completed before this failure",
			"completed",
			"another-run",
			1,
		],
		["the completed alert is about this same run", "completed", RUN.id, 0],
		["the alert was cancelled", "cancelled", "another-run", 0],
	] as const)(
		"raises a repeating skill's failure again when %s",
		async (_name, disposition, alertedRun, created) => {
			mocks.getWorkItemBySourceIntentId.mockResolvedValueOnce({
				id: "wi-alert-1",
				disposition,
				completedAt: "2026-07-11T03:00:00.000Z",
				metadata: { skillRunId: alertedRun },
			});
			mocks.getSkillRun.mockResolvedValue(RUN);
			await observeFailure();
			expect(mocks.createWorkItem).toHaveBeenCalledTimes(created);
			if (created)
				expect(mocks.createWorkItem).toHaveBeenCalledWith(
					expect.anything(),
					expect.objectContaining({
						sourceIntentId: `${sourceIntentId}:after:wi-alert-1`,
					}),
				);
		},
	);

	it("skips alerts for intentionally failing conformance fixtures", async () => {
		mocks.getSkillRun.mockResolvedValue({
			...RUN,
			skillSlug: "workflow-kitchen-sink",
		});
		await observeFailure();
		expect(mocks.createWorkItem).not.toHaveBeenCalled();
	});

	it("keeps status reconciliation available when an alert write fails", async () => {
		mocks.getSkillRun.mockResolvedValue({
			...RUN,
			status: "failed",
			error: failure,
		});
		mocks.createWorkItem.mockRejectedValue(new Error("d1 unavailable"));
		await expect(observeFailure(null)).resolves.toMatchObject({
			status: "failed",
		});
		expect(mocks.createWorkItem).toHaveBeenCalledOnce();
	});
});

describe("skill workflow history repair", () => {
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
		mocks.listSkillRunsByIds.mockResolvedValue([
			{ ...repaired, hasResult: 0, hasError: 0 },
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
			restartId: stale.restartCommandId,
			engine: { status: "queued" },
		});
		await expect(
			workflowClient({ fetch }).runWorkflowHistory({}),
		).resolves.toEqual({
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
		expect(mocks.restartTediSubmissionAttempt).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ restartId: "restart-8", executionEpoch: 8 }),
		);
	});

	it("returns the result's own fields when it is the first to see a run finish", async () => {
		const listed = { ...RUN, hasResult: 0, hasError: 0, testPassed: null };
		mocks.listSkillRunsForSkill.mockResolvedValue([listed]);
		mocks.listSkillRunsByIds.mockResolvedValue([
			{
				...listed,
				status: "completed",
				hasResult: 1,
				testPassed: false,
				resultSummary: "Checked 3 files",
			},
		]);
		const { runs } = await workflowClient({
			fetch: runtimeFetch({ status: "completed" }),
		}).runWorkflowHistory({ skillId: RUN.skillId });
		expect(runs).toMatchObject([
			{
				status: "completed",
				hasResult: true,
				testPassed: false,
				resultSummary: "Checked 3 files",
			},
		]);
	});

	it("keeps Run again inputs intact while withholding billing figures from history summaries", async () => {
		const note =
			"Proof: run settled charge USD 0.4177 provider cost (4,177 credits).";
		const params = { result: { note }, engine: { output: { note } } };
		mocks.listSkillRunsForSkill.mockResolvedValue([
			{
				...RUN,
				status: "completed",
				hasResult: 1,
				hasError: 0,
				params,
				resultSummary: note,
			},
		]);

		const { runs } = await workflowClient().runWorkflowHistory({
			skillId: RUN.skillId,
		});
		const [run] = runs;
		// Run again copies these parameters into the next run's form.
		expect(run?.params).toEqual(params);
		expect(run?.resultSummary).toContain("[see /usage]");
		expect(run?.resultSummary).not.toMatch(/0\.4177|4,177/);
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
		// MCP rejects extra keys on the entire history response.
		expect(SkillRunSummarySchema.strict().array().parse(runs)).toMatchObject([
			{ hasResult: false, hasError: true },
		]);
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
			completedAt: failed.completedAt,
			engine: { status: "failed" },
		});
		await expect(
			workflowClient({ fetch }).listWorkflowRetryCandidates({ limit: 50 }),
		).resolves.toMatchObject({
			candidates: [
				{
					runId: RUN.id,
					status: "failed",
					executionEpoch: RUN.executionEpoch,
					restartId: "activity:run-1:7",
				},
			],
		});
		expect(mocks.listSkillWorkflowRetryCandidateRuns).toHaveBeenCalledWith(
			expect.anything(),
			RUN.organizationId,
			RUN.runtimeEnvironment,
			50,
		);
	});
});

describe("skill workflow revoke retirement fence", () => {
	const revoke = { runId: RUN.id, reason: "cleanup" };
	const claimed: SkillRun = {
		...RUN,
		status: "completed",
		error: "REVOKED: cleanup",
		workflowRetiredAt: "2026-07-12T00:01:00.000Z",
	};

	beforeEach(() => {
		mocks.getSkillRun.mockResolvedValue({ ...RUN, status: "completed" });
		mocks.deleteRunArtifacts.mockResolvedValue(2);
		mocks.deleteFactsByRunId.mockResolvedValue(3);
		mocks.retireSkillRunForRevocation.mockResolvedValue(true);
	});

	it.each([
		["active", {}],
		[
			"admission-ambiguous",
			{
				status: "failed" as const,
				error: "WORKFLOW_ADMISSION_PENDING: create result unknown",
			},
		],
		[
			"restart-ambiguous",
			{
				status: "completed" as const,
				restartRequestedAt: "2026-07-12T00:01:00.000Z",
				restartCommandId: "restart-1",
			},
		],
	] as const)(
		"rejects %s rows before any destructive work",
		async (_name, overrides) => {
			mocks.getSkillRun.mockResolvedValue({ ...RUN, ...overrides });
			const fetch = vi.fn();

			await expect(
				workflowClient({ fetch }).revokeSkillRun(revoke),
			).rejects.toMatchObject({ code: "CONFLICT" });
			expect(fetch).not.toHaveBeenCalled();
			expect(mocks.retireSkillRunForRevocation).not.toHaveBeenCalled();
			expect(mocks.deleteRunArtifacts).not.toHaveBeenCalled();
			expect(mocks.deleteFactsByRunId).not.toHaveBeenCalled();
		},
	);

	it("requires a raw terminal Cloudflare engine snapshot", async () => {
		const fetch = runtimeFetch({
			status: "completed",
			engine: { status: "running" },
		});

		await expect(
			workflowClient({ fetch }).revokeSkillRun(revoke),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringContaining("WORKFLOW_ENGINE_NOT_TERMINAL"),
		});
		expect(mocks.retireSkillRunForRevocation).not.toHaveBeenCalled();
		expect(mocks.deleteRunArtifacts).not.toHaveBeenCalled();
		expect(mocks.deleteFactsByRunId).not.toHaveBeenCalled();
	});

	it("retires a terminal run before deleting any sourced state", async () => {
		const fetch = runtimeFetch({
			status: "completed",
			engine: { status: "complete" },
		});

		await expect(
			workflowClient({ fetch }).revokeSkillRun(revoke),
		).resolves.toMatchObject({
			revoked: true,
			artifactsDeleted: 2,
			factsDeleted: 3,
		});
		expect(mocks.retireSkillRunForRevocation).toHaveBeenCalledBefore(
			mocks.deleteRunArtifacts,
		);
		expect(mocks.retireSkillRunForRevocation).toHaveBeenCalledBefore(
			mocks.deleteFactsByRunId,
		);
		expect(mocks.retireSkillRunForRevocation).toHaveBeenCalledWith(
			expect.anything(),
			{
				runId: RUN.id,
				organizationId: RUN.organizationId,
				runtimeEnvironment: RUN.runtimeEnvironment,
				expectedExecutionEpoch: RUN.executionEpoch,
				reason: "cleanup",
			},
		);
	});

	it("allows a terminal operator-aborted instance to be revoked", async () => {
		mocks.getSkillRun.mockResolvedValue({
			...RUN,
			status: "canceled",
			workflowRetiredAt: "2026-07-12T00:01:00.000Z",
		});
		const fetch = vi.fn();

		await expect(
			workflowClient({ fetch }).revokeSkillRun(revoke),
		).resolves.toMatchObject({ revoked: true });
		expect(fetch).not.toHaveBeenCalled();
		expect(mocks.retireSkillRunForRevocation).toHaveBeenCalledOnce();
	});

	it("repairs partial cleanup after a durable revoke claim", async () => {
		mocks.getSkillRun.mockResolvedValue(claimed);
		const fetch = vi.fn();

		await expect(
			workflowClient({ fetch }).revokeSkillRun({ runId: RUN.id }),
		).resolves.toMatchObject({
			revoked: true,
			reason: "cleanup",
			artifactsDeleted: 2,
			factsDeleted: 3,
		});
		expect(fetch).not.toHaveBeenCalled();
		expect(mocks.retireSkillRunForRevocation).not.toHaveBeenCalled();
	});

	it("refuses to rewrite the audit reason on a claimed cleanup retry", async () => {
		mocks.getSkillRun.mockResolvedValue(claimed);

		await expect(
			workflowClient().revokeSkillRun({
				...revoke,
				reason: "different reason",
			}),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringContaining("different audit reason"),
		});
		expect(mocks.deleteRunArtifacts).not.toHaveBeenCalled();
		expect(mocks.deleteFactsByRunId).not.toHaveBeenCalled();
	});
});
