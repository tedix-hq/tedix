import { DatabaseSync } from "node:sqlite";
import { createDbClient } from "@tedix/db/client";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import { gitCommitAliases } from "@tedix/db/schema/git-commit-aliases";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../../orpc";

const mocks = vi.hoisted(() => ({
	home: vi.fn(),
	member: vi.fn(),
	tedi: vi.fn(),
	item: vi.fn(),
	attempts: vi.fn(),
	complete: vi.fn(),
	policy: vi.fn(),
	coordinator: vi.fn(),
	submissions: vi.fn(),
	comment: vi.fn(),
	pack: vi.fn(),
	manifest: vi.fn(),
	delivery: vi.fn(),
	observations: vi.fn(),
	lessons: vi.fn(),
	linkedPolicy: vi.fn(),
}));
vi.mock("@orpc/server", async (original) => ({
	...(await original<typeof import("@orpc/server")>()),
	createRouterClient: () => ({ resolveAgentTransportPolicy: mocks.policy }),
}));
vi.mock("../mcp-governance", () => ({ mcpGovernanceContractRouter: {} }));
vi.mock("@tedix/db/queries/kernel-run-reads", () => ({
	getKernelRuntimeRun: mocks.home,
}));
vi.mock("@tedix/db/queries/member-reads", () => ({
	getMemberByUserId: mocks.member,
}));
vi.mock("../work-items-tedi-access", () => ({ assertTediAccess: mocks.tedi }));
vi.mock("@tedix/db/queries/work-items/attempt-reads", () => ({
	listWorkItemAttempts: mocks.attempts,
}));
vi.mock("@tedix/db/queries/work-items/attempt-authority", () => ({
	getAuthoritativeWorkItemAttempt: mocks.coordinator,
}));
vi.mock("@tedix/db/queries/work-items/work-item-reads", () => ({
	getWorkItemById: mocks.item,
}));
vi.mock("@tedix/db/queries/work-items/work-item-complete", () => ({
	completeWorkItem: mocks.complete,
}));
vi.mock("@tedix/db/queries/runtime-submissions/read-models", () => ({
	listSubmissionsByRun: mocks.submissions,
}));
vi.mock("@tedix/db/queries/work-items/comments", () => ({
	getWorkItemCommentById: mocks.comment,
}));
vi.mock("@tedix/db/queries/kernel-runtime-support", () => ({
	getActiveOrganizationPolicyPack: mocks.pack,
}));
vi.mock("@tedix/db/queries/repository-push-observations", () => ({
	findRepositoryPushObservations: mocks.observations,
}));
vi.mock("../../../kernel/request-target-readers", () => ({
	readConfiguredRepositoryDelivery: mocks.delivery,
}));
vi.mock("@tedix/ssrf-guard", () => ({ guardedFetch: mocks.manifest }));
vi.mock("@tedix/db/queries/work-items/delegation-autonomy", () => ({
	readDelegationAutonomyLessons: mocks.lessons,
}));
vi.mock("@tedix/db/queries/control-plane/definitions", () => ({
	getPolicyPackById: mocks.linkedPolicy,
}));
import { closeoutDelegatedWork } from "./delegated-closeout";
import { assertNativeStewardCloseout } from "./native-steward-closeout-validation";
import { prepareNativeStewardCloseout } from "./native-steward-closeout";

const project = "11111111-1111-4111-8111-111111111111";
const sha = "a".repeat(40);
const input = {
	id: "target",
	homeRunId: "home",
	runId: "child",
	linkedWorkItemId: "linked",
	sha,
};
const sqlite = new DatabaseSync(":memory:");
sqlite.exec(schemaDdl(gitCommitAliases));
const context = {
	authType: "service-binding",
	tediId: "tedi",
	organizationId: "org",
	db: createDbClient(createD1Facade(sqlite)),
	headers: new Headers({ "X-Tedix-Caller-Source": "http-platform-client" }),
} as BaseContext;
const item = {
	id: "target",
	orgId: "org",
	projectId: project,
	disposition: "accepted",
	workKind: "coding",
	riskLevel: "medium",
	version: 7,
};
const home = () => ({
	status: "running",
	delegatedTediId: "tedi",
	childRunId: "child",
	metadata: {
		workItemId: "linked",
		redriveInput: {
			descopeUserId: "subject",
			content: `Work backlog hygiene in project ${project}: Mark each completed with a closing comment.`,
		},
		homeDelegation: {
			workOrder: {
				capabilityPlan: {
					version: "delegation-capabilities.v1",
					requiredCapabilities: ["work.closeout"],
					allowedToolIds: ["close_completed_work_item"],
					missingCapabilities: [],
					urls: [],
					outputIds: [],
				},
			},
		},
	},
});
const linkedAttempt = {
	executorType: "tedi",
	executorId: "tedi",
	runId: "child",
	runtimeState: "running",
	expiresAt: "2099-01-01T00:00:00Z",
};
const settledAttempt = {
	id: "settled",
	runtimeState: "finished",
	outcome: "succeeded",
	finishedAt: "2026-10-20",
	summary: `Landed ${sha}`,
};

beforeEach(() => {
	vi.resetAllMocks();
	mocks.home.mockResolvedValue(home());
	mocks.member.mockResolvedValue({
		status: "active",
		role: "owner",
		userId: "owner",
	});
	mocks.tedi.mockResolvedValue({ id: "tedi", status: "active" });
	mocks.item.mockResolvedValue(item);
	mocks.policy.mockResolvedValue({
		autonomy: { version: 1, maxRisk: "medium" },
		requireExplicitApprovalPolicy: false,
	});
	mocks.attempts.mockImplementation(async (_db, { workItemId }) => ({
		data: [
			workItemId === input.linkedWorkItemId ? linkedAttempt : settledAttempt,
		],
	}));
	mocks.complete.mockResolvedValue({ ...item, disposition: "completed" });
});
describe("native project-scoped Home closeout", () => {
	it("records the acting tedi, delegating owner and settled Attempt; uses target version CAS", async () => {
		expect(await closeoutDelegatedWork(context, input)).toMatchObject({
			disposition: "completed",
		});
		expect(mocks.complete).toHaveBeenCalledWith(
			context.db,
			expect.objectContaining({
				actor: { type: "tedi", id: "tedi" },
				expectedWorkItemVersion: item.version,
				closingComment: expect.objectContaining({
					metadata: expect.objectContaining({
						delegatedByUserId: "owner",
						settledAttemptId: "settled",
					}),
				}),
			}),
		);
	});
	for (const [label, alter] of [
		[
			"wrong child",
			() => mocks.home.mockResolvedValue({ ...home(), childRunId: "other" }),
		],
		[
			"inactive owner",
			() =>
				mocks.member.mockResolvedValue({ status: "inactive", role: "owner" }),
		],
		[
			"member requester",
			() =>
				mocks.member.mockResolvedValue({ status: "active", role: "member" }),
		],
		[
			"foreign project",
			() => mocks.item.mockResolvedValue({ ...item, projectId: "other" }),
		],
		[
			"critical target",
			() => mocks.item.mockResolvedValue({ ...item, riskLevel: "critical" }),
		],
		[
			"canonical completion always ask",
			() =>
				mocks.policy.mockResolvedValue({
					autonomy: {
						version: 1,
						maxRisk: "medium",
						askForClasses: ["tool:tedix:tedix__complete_work_item"],
					},
				}),
		],
		[
			"tedi always ask",
			() =>
				mocks.policy.mockResolvedValue({
					autonomy: { version: 1, maxRisk: "medium" },
					requireExplicitApprovalPolicy: true,
				}),
		],
		[
			"unproven SHA",
			() =>
				mocks.attempts.mockResolvedValueOnce({
					data: [{ ...settledAttempt, summary: "Partial work" }],
				}),
		],
	] as const)
		it(`denies ${label} without mutation`, async () => {
			alter();
			await expect(closeoutDelegatedWork(context, input)).rejects.toMatchObject(
				{ code: "FORBIDDEN" },
			);
			expect(mocks.complete).not.toHaveBeenCalled();
		});
	for (const invalid of [
		{ expiresAt: "2020-01-01T00:00:00Z" },
		{ executorId: "another-tedi" },
		{ runId: "another-run" },
		{ runtimeState: "finished" },
	])
		it(`rejects a linked Attempt fence mismatch: ${JSON.stringify(invalid)}`, async () => {
			mocks.attempts
				.mockResolvedValueOnce({ data: [settledAttempt] })
				.mockResolvedValueOnce({ data: [{ ...linkedAttempt, ...invalid }] });
			await expect(closeoutDelegatedWork(context, input)).rejects.toMatchObject(
				{ code: "FORBIDDEN" },
			);
			expect(mocks.complete).not.toHaveBeenCalled();
		});
	it("rejects a target in another organization even in the authorized project", async () => {
		mocks.item.mockResolvedValue({ ...item, orgId: "another-org" });
		await expect(closeoutDelegatedWork(context, input)).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		expect(mocks.complete).not.toHaveBeenCalled();
	});
	it("rejects MCP transport and self-closeout", async () => {
		await expect(
			closeoutDelegatedWork(
				{
					...context,
					serviceBindingAuthorization: { source: "mcp-tool", toolId: "fake" },
				},
				input,
			),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			closeoutDelegatedWork(context, { ...input, id: "linked" }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(mocks.complete).not.toHaveBeenCalled();
	});
});

const nativeTargetId = "22222222-2222-4222-8222-222222222222";
const nativeLinkedId = "33333333-3333-4333-8333-333333333333";
const nativeProof = {
	homeRunId: "native-home",
	runId: "native-child",
	linkedWorkItemId: nativeLinkedId,
	expectedWorkItemVersion: 7,
};
const nativeInput = { id: nativeTargetId, nativeStewardCloseout: nativeProof };
const nativeTargets = [
	{
		id: nativeTargetId,
		expectedWorkItemVersion: 7,
		repositoryTargetId: "configured-os",
	},
];
const liveSha = "b".repeat(40);
function nativeFixture() {
	const nativeItem = {
		...item,
		id: nativeTargetId,
		createdAt: "2026-11-01T12:00:00.000Z",
		riskLevel: "high",
		stewardType: "tedi",
		stewardId: "tedi",
	};
	const nativeHome = home();
	nativeHome.childRunId = nativeProof.runId;
	nativeHome.metadata.workItemId = nativeLinkedId;
	Object.assign(nativeHome.metadata.redriveInput, {
		runtimeMetadata: { stewardCloseoutTargets: nativeTargets },
	});
	Object.assign(nativeHome.metadata.homeDelegation.workOrder, {
		capabilityPlan: {
			version: "delegation-capabilities.v1",
			requiredCapabilities: ["work.steward_closeout"],
			allowedToolIds: ["read_steward_work", "complete_steward_work"],
			missingCapabilities: [],
			urls: [],
			outputIds: [],
			stewardCloseoutTargets: nativeTargets,
		},
	});
	const latest = {
		id: "source-attempt",
		workItemId: nativeTargetId,
		runtimeState: "finished",
		outcome: "succeeded",
		finishedAt: "2026-11-04T20:00:00.000Z",
		startedAt: "2026-11-04T19:00:00.000Z",
		metadata: { settlement: { mode: "commit", commitShas: [sha] } },
	};
	const coordinator = {
		id: "coordinator-attempt",
		admissionId: "admission",
		executorType: "tedi",
		executorId: "tedi",
		runId: nativeProof.runId,
	};
	mocks.home.mockResolvedValue(nativeHome);
	mocks.item.mockImplementation(async (_db, id) =>
		id === nativeLinkedId
			? { ...nativeItem, id: nativeLinkedId, disposition: "accepted" }
			: nativeItem,
	);
	mocks.attempts.mockImplementation(async (_db, p) => ({
		data: [p.workItemId === nativeLinkedId ? coordinator : latest],
	}));
	mocks.coordinator.mockResolvedValue(coordinator);
	mocks.submissions.mockResolvedValue([]);
	mocks.comment.mockResolvedValue(null);
	mocks.lessons.mockResolvedValue([]);
	mocks.linkedPolicy.mockResolvedValue(null);
	mocks.member.mockResolvedValue({
		status: "active",
		role: "owner",
		userId: "owner",
		descopeUserId: "subject",
	});
	mocks.policy.mockResolvedValue({
		autonomy: { version: 1, maxRisk: "medium", askForClasses: [] },
		requireExplicitApprovalPolicy: false,
	});
	mocks.pack.mockResolvedValue({
		id: "policy-pack",
		definition: {
			kernelRequestCoordinator: {
				version: 1,
				enabled: true,
				nextOwner: "steward",
				retryMs: 1000,
				probeTimeoutMs: 1000,
				maxProbeAttempts: 1,
				runBudgetMs: 1000,
				workAttemptDelivery: {
					observerProjectId: project,
					verifyWindowMs: 60000,
				},
				repositoryTargets: [
					{
						id: "configured-os",
						repository: "fictional/platform",
						shipRepository: "fictional/ops",
						workflowId: "ship.yml",
						surface: "os",
						liveManifestUrl: "https://fixture.invalid/manifest",
						maxAgeMs: 10000,
					},
				],
			},
		},
	});
	mocks.manifest.mockImplementation(
		async () =>
			new Response(
				JSON.stringify({
					repository: "fictional/platform",
					surface: "os",
					commitSha: liveSha,
				}),
			),
	);
	const delivery = {
		liveSha,
		shipSha: liveSha,
		shipStatus: "success",
		surface: "os",
		evidenceRefs: ["managed-receipt"],
		mainSha: "c".repeat(40),
		sourceAncestry: {
			sourceCommit: sha,
			liveCommitSha: liveSha,
			mainCommitSha: "c".repeat(40),
		},
	};
	mocks.delivery.mockResolvedValue(delivery);
	mocks.observations.mockResolvedValue([
		{ id: "push", sha, beforeSha: "0".repeat(40), commitShas: [sha] },
	]);
	return { nativeItem, nativeHome, latest, delivery };
}

describe("native steward metadata closeout", () => {
	it("binds the write fence and completion receipt to verified source and delivery", async () => {
		const f = nativeFixture();
		const result = await prepareNativeStewardCloseout(context, nativeInput);
		expect(result.fence).toMatchObject({
			sourceAttemptId: f.latest.id,
			sourceCommit: sha,
			targetWorkItemVersion: nativeProof.expectedWorkItemVersion,
		});
		expect(result.closingComment?.metadata).toMatchObject({
			sourceCommit: sha,
			liveCommitSha: liveSha,
			evidenceRefs: ["managed-receipt", "repository-observation:push"],
		});
	});
	it("rejects a non-JSON live manifest", async () => {
		nativeFixture();
		mocks.manifest.mockResolvedValueOnce(
			new Response("<html>Unavailable</html>"),
		);

		await expect(
			prepareNativeStewardCloseout(context, nativeInput),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(mocks.delivery).not.toHaveBeenCalled();
	});
	it("rejects an oversized live manifest and cancels the remaining body", async () => {
		nativeFixture();
		const encoder = new TextEncoder();
		const manifest = JSON.stringify({
			repository: "fictional/platform",
			surface: "os",
			commitSha: liveSha,
		});
		const padding = " ".repeat(600_000);
		const chunks = [
			encoder.encode(manifest + padding),
			encoder.encode(padding),
		];
		const pull = vi.fn(
			(controller: ReadableStreamDefaultController<Uint8Array>) => {
				const chunk = chunks.shift();
				if (chunk) controller.enqueue(chunk);
				else controller.close();
			},
		);
		const cancel = vi.fn();
		const body = new ReadableStream({ pull, cancel }, { highWaterMark: 0 });
		mocks.manifest.mockResolvedValueOnce(new Response(body));

		await expect(
			prepareNativeStewardCloseout(context, nativeInput),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(cancel).toHaveBeenCalledOnce();
		expect(mocks.delivery).not.toHaveBeenCalled();
	});
	it("requires a canonical source commit receipt", async () => {
		const f = nativeFixture();
		Reflect.deleteProperty(f.latest.metadata, "settlement");
		Object.assign(f.latest.metadata, { sourceCommit: sha });
		await expect(
			prepareNativeStewardCloseout(context, nativeInput),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});
	it.each([
		"steward",
		"version",
		"bound targets",
		"abort",
		"source failed",
		"explicit approval",
		"manifest surface",
		"delivery changed",
		"source push unobserved",
	])("refuses closeout when %s fails verification", async (kind) => {
		const f = nativeFixture();
		if (kind === "steward") f.nativeItem.stewardId = "other";
		if (kind === "version") f.nativeItem.version = 8;
		if (kind === "bound targets")
			Object.assign(f.nativeHome.metadata.redriveInput, {
				runtimeMetadata: {
					stewardCloseoutTargets: [
						{ ...nativeTargets[0], expectedWorkItemVersion: 8 },
					],
				},
			});
		if (kind === "abort")
			mocks.submissions.mockResolvedValue([
				{ abortRequestedAt: "2026-11-04T20:00:00Z" },
			]);
		if (kind === "source failed") f.latest.outcome = "failed";
		if (kind === "explicit approval")
			mocks.policy.mockResolvedValue({
				autonomy: { version: 1, maxRisk: "medium" },
				requireExplicitApprovalPolicy: true,
			});
		if (kind === "manifest surface")
			mocks.manifest.mockResolvedValue(
				new Response(
					JSON.stringify({
						repository: "fictional/platform",
						surface: "api",
						commitSha: liveSha,
					}),
				),
			);
		if (kind === "delivery changed")
			mocks.delivery.mockResolvedValue({
				liveSha: sha,
				shipSha: liveSha,
				shipStatus: "success",
				surface: "os",
				evidenceRefs: [],
			});
		if (kind === "source push unobserved")
			mocks.observations.mockResolvedValue([]);
		await expect(
			prepareNativeStewardCloseout(context, nativeInput),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});
	it("rejects a target version changed during provider verification", async () => {
		const { nativeItem, delivery } = nativeFixture();
		mocks.delivery.mockImplementationOnce(async () => {
			nativeItem.version += 1;
			return delivery;
		});
		await expect(
			prepareNativeStewardCloseout(context, nativeInput),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});
	it("rejects MCP and self-target authority before reading private context", async () => {
		nativeFixture();
		await expect(
			assertNativeStewardCloseout(
				{ ...context, authType: "apikey" },
				nativeInput,
			),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			assertNativeStewardCloseout(context, {
				...nativeInput,
				id: nativeLinkedId,
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(mocks.home).not.toHaveBeenCalled();
	});
	it("reads back only the same completion receipt at exactly expected version plus one", async () => {
		const f = nativeFixture();
		f.nativeItem.disposition = "completed";
		f.nativeItem.version = nativeProof.expectedWorkItemVersion + 1;
		const commentId = `${nativeProof.homeRunId}:steward-closeout:${nativeTargetId}:v${nativeProof.expectedWorkItemVersion}`;
		Object.assign(f.nativeItem, {
			metadata: { completionCommentId: commentId },
		});
		const comment = {
			id: commentId,
			orgId: "org",
			workItemId: nativeTargetId,
			authorType: "tedi",
			authorId: "tedi",
			metadata: {
				source: "native-steward-closeout.v1",
				homeRunId: nativeProof.homeRunId,
				childRunId: nativeProof.runId,
				linkedWorkItemId: nativeLinkedId,
				targetWorkItemVersion: nativeProof.expectedWorkItemVersion,
			},
		};
		mocks.comment.mockResolvedValue(comment);
		await expect(
			prepareNativeStewardCloseout(context, nativeInput),
		).resolves.toMatchObject({
			completed: true,
			fence: null,
			closingComment: null,
		});
		comment.metadata.childRunId = "foreign";
		await expect(
			assertNativeStewardCloseout(context, nativeInput),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		comment.metadata.childRunId = nativeProof.runId;
		f.nativeItem.version += 1;
		await expect(
			assertNativeStewardCloseout(context, nativeInput),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});
});

it("refuses a platform autonomy opt-out introduced during provider verification", async () => {
	nativeFixture();
	mocks.policy
		.mockResolvedValueOnce({
			autonomy: { version: 1, maxRisk: "medium" },
			requireExplicitApprovalPolicy: false,
		})
		.mockResolvedValue({
			autonomy: { version: 1, maxRisk: "medium" },
			platformAutonomy: false,
			requireExplicitApprovalPolicy: false,
		});
	await expect(
		prepareNativeStewardCloseout(context, nativeInput),
	).rejects.toMatchObject({ code: "FORBIDDEN" });
	expect(mocks.delivery).toHaveBeenCalled();
});
