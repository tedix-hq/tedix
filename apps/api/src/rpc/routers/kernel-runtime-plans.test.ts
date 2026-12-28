import {
	kernelRuntimeEvents,
	kernelRuntimeRuns,
} from "@tedix/db/schema-pg/tables/kernel";
import { tediRuntimeEvents } from "@tedix/db/schema-pg/tables/tedis";
import {
	workItems,
	workAttempts,
	workItemRelations,
	workItemComments,
} from "@tedix/db/schema-pg/tables/work";
import "./__tests__/kernel-runtime-work-mocks";
import { describe, expect, it, vi } from "vite-plus/test";
import { startWorkItemAttempt } from "@tedix/db/queries/work-items/attempts";
import {
	buildModelHomePlan,
	kernelPlanAssistantContent,
} from "./kernel/plan-dispatch";
import {
	normalizeRouteDecisionCandidate,
	KernelRouteDecisionSchema,
} from "./kernel/route-schema";
import { recordHomePlanAssignmentCompletion } from "./kernel/run-store-plan-assignment-completion";
import { kernelRuntimeTestHooks } from "./kernel-runtime/kernel-test-hooks";
import {
	createKernelRuntimeDb,
	createContext,
	createKernelRuntimeClient,
	childRuntimeEvent,
	planAssignmentSeed,
	seedDependencyPlanRun,
	seedTwoOwnerPlanRun,
} from "./__tests__/kernel-runtime-db";

type DelegateRunner = NonNullable<
	Parameters<typeof kernelRuntimeTestHooks.setDelegateRunnerForTest>[0]
>;

async function setupPlanTest() {
	const db = await createKernelRuntimeDb();
	const context = createContext(db);
	const client = createKernelRuntimeClient(context);
	const delegateRunner = vi.fn<DelegateRunner>(async (input) => ({
		childConversationId: "agent:main:main",
		childRunId: `${input.delegateToTediId}:mcp:${input.childRunId.replaceAll(":", "_")}`,
		status: "queued",
	}));
	kernelRuntimeTestHooks.setDelegateRunnerForTest(delegateRunner);
	return { db, context, client, delegateRunner };
}

const cto = planAssignmentSeed({
	id: "assign-cto",
	ownerTediId: "tedi-cto",
	ownerLabel: "CTO",
});
const cmo = planAssignmentSeed({
	id: "assign-cmo",
	ownerTediId: "tedi-cmo",
	ownerLabel: "CMO",
});
const ctoBlocksCmo = {
	fromOwnerTediId: cto.ownerTediId,
	toOwnerTediId: cmo.ownerTediId,
	reason: "CMO waits on CTO.",
};

describe("kernel runtime router: plans", () => {
	it("parks a model-selected Home plan and dispatches its assignments after approval", async () => {
		const { db, context, client, delegateRunner } = await setupPlanTest();
		const runId = "home-plan-approve-1";
		const originalRequest = `The launch needs a timeline and its numbers need checking.
${"Supporting detail. ".repeat(900)}
Middle acceptance: the independent oracle must remain unchanged.
${"Further context. ".repeat(1000)}
Final acceptance: preserve both merge parents.`;
		const roster = [
			{ id: "tedi-cpo", slug: "cpo", name: "CPO" },
			{ id: "tedi-echo", slug: "echo", name: "Echo" },
		];
		const route = KernelRouteDecisionSchema.parse(
			normalizeRouteDecisionCandidate({
				routeKind: "propose_tedi_plan",
				confidence: 0.9,
				risk: "medium",
				rationale: "The timeline and data validation need distinct owners.",
				plan: {
					assignments: [
						{
							ownerTediId: "tedi-cpo",
							objective: "Draft the launch timeline.",
						},
						{
							ownerTediId: "tedi-echo",
							objective: "Validate the launch numbers.",
						},
					],
					dependencies: [],
				},
			}),
		);
		kernelRuntimeTestHooks.setKernelForTest(async ({ runId, planRequest }) => {
			const homePlan = buildModelHomePlan({
				route,
				roster,
				runId: runId!,
				...planRequest!,
			});
			return (
				homePlan && {
					route,
					homePlan,
					assistantContent: kernelPlanAssistantContent(homePlan),
					contextManifest: {
						version: 1,
						budgetTokens: 0,
						sources: [],
						historyCompaction: null,
					},
				}
			);
		});
		const proposed = await client.enqueueMessage({
			conversationId: "home:plan",
			idempotencyKey: runId,
			content: originalRequest,
		});
		expect(proposed).toMatchObject({
			status: "requires_approval",
			homePlan: { status: "proposed" },
			assistantMessage: {
				content: expect.stringContaining("Validate the launch numbers."),
			},
		});
		expect(await db.read(workItems)).toHaveLength(0);
		expect(delegateRunner).not.toHaveBeenCalled();

		const approved = await client.approvePlanAssignments({ runId });
		await Promise.all(context.waitUntilPromises);

		expect(
			(await db.read(workItems)).map((item) => item.accountableOwnerId),
		).toEqual(["tedi-cpo", "tedi-echo"]);
		expect(approved.assignments.map((assignment) => assignment.status)).toEqual(
			["queued", "queued"],
		);
		expect(
			delegateRunner.mock.calls.map(([dispatch]) => ({
				owner: dispatch.delegateToTediId,
				workItemId: dispatch.metadata?.workItemId,
				assignmentId: dispatch.metadata?.homePlanAssignmentId,
			})),
		).toEqual([
			{
				owner: "tedi-cpo",
				workItemId: (await db.read(workItems))[0]?.id,
				assignmentId: proposed.homePlan?.assignments[0]?.id,
			},
			{
				owner: "tedi-echo",
				workItemId: (await db.read(workItems))[1]?.id,
				assignmentId: proposed.homePlan?.assignments[1]?.id,
			},
		]);
		for (const item of await db.read(workItems)) {
			expect(item.description).toContain(originalRequest);
		}
		for (const [dispatch] of delegateRunner.mock.calls) {
			expect(dispatch.content).toContain(originalRequest);
		}
		expect(delegateRunner.mock.calls[0]?.[0].content).toContain(
			"Do not perform, summarize, or claim completion of another owner's objective",
		);
		expect(await db.read(kernelRuntimeEvents)).toContainEqual(
			expect.objectContaining({
				runId,
				kind: "decision.recorded",
				payload: expect.objectContaining({ action: "home.plan.approved" }),
			}),
		);
	});

	it("does not let another tenant approve a plan by run ID", async () => {
		const { db, context, delegateRunner } = await setupPlanTest();
		const runId = "home-plan-tenant";
		await seedTwoOwnerPlanRun(db, runId);
		const foreignClient = createKernelRuntimeClient({
			...context,
			organizationId: "other-org",
			apiKey: { ...context.apiKey!, organizationId: "other-org" },
		});

		await expect(
			foreignClient.approvePlanAssignments({ runId }),
		).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		expect(await db.read(workItems)).toHaveLength(0);
		expect(delegateRunner).not.toHaveBeenCalled();
	});

	it("persists a rejected dispatch without failing its independent sibling", async () => {
		const { db, client, delegateRunner } = await setupPlanTest();
		const runId = "home-plan-dispatch-failure";
		await seedTwoOwnerPlanRun(db, runId);
		delegateRunner.mockRejectedValueOnce(new Error("runtime_unavailable"));

		const approved = await client.approvePlanAssignments({ runId });

		const assignments = [
			{
				ownerTediId: "tedi-cpo",
				status: "failed",
				error: expect.stringContaining("runtime_unavailable"),
			},
			{ ownerTediId: "tedi-echo", status: "queued" },
		];
		expect(approved.assignments).toMatchObject(assignments);
		expect(
			(await db.read(kernelRuntimeRuns)).find((row) => row.id === runId)
				?.metadata,
		).toMatchObject({
			homePlan: { assignments },
		});
	});

	it("refuses to re-approve an already queued assignment by id", async () => {
		const { db, client, delegateRunner } = await setupPlanTest();
		const runId = "home-plan-requeue";
		const [cpo] = await seedTwoOwnerPlanRun(db, runId);
		await client.approvePlanAssignments({ runId });
		const attempts = (await db.read(workAttempts)).length;
		delegateRunner.mockClear();

		await expect(
			client.approvePlanAssignments({ runId, assignmentIds: [cpo!.id] }),
		).rejects.toMatchObject({
			code: "BAD_REQUEST",
			message: expect.stringContaining(
				"No proposed Home plan assignments matched",
			),
		});
		expect(await db.read(workAttempts)).toHaveLength(attempts);
		expect(delegateRunner).not.toHaveBeenCalled();
	});

	it("persists a failed admission without abandoning the already-queued sibling", async () => {
		const { db, client, delegateRunner } = await setupPlanTest();
		const runId = "home-plan-admission-failure";
		await seedTwoOwnerPlanRun(db, runId);
		const start = vi.mocked(startWorkItemAttempt);
		start
			.mockImplementationOnce(start.getMockImplementation()!)
			.mockRejectedValueOnce(new Error("CONFLICT: active Attempt"));

		const approved = await client.approvePlanAssignments({ runId });

		const assignments = [
			{ ownerTediId: "tedi-cpo", status: "queued" },
			{
				ownerTediId: "tedi-echo",
				status: "failed",
				childRunId: null,
				error: expect.stringContaining("CONFLICT"),
			},
		];
		expect(approved.assignments).toMatchObject(assignments);
		expect(
			(await db.read(kernelRuntimeRuns)).find((row) => row.id === runId)
				?.metadata,
		).toMatchObject({
			homePlan: { assignments },
		});
		expect(delegateRunner).toHaveBeenCalledTimes(1);
	});

	it("queues only one writer and persists blockers for the rest", async () => {
		const { db, client, delegateRunner } = await setupPlanTest();
		const runId = "home-plan-write-race";
		await seedDependencyPlanRun(db, {
			runId,
			assignments: [
				{ ...cto, objective: "Deploy the shared config bundle" },
				{ ...cmo, objective: "Update the shared campaign ledger" },
				{
					...planAssignmentSeed({
						id: "assign-cpo",
						ownerTediId: "tedi-cpo",
						ownerLabel: "CPO",
					}),
					objective: "Publish the shared roadmap doc",
				},
			],
			dependencies: [],
		});

		const approved = await client.approvePlanAssignments({ runId });

		expect(delegateRunner).toHaveBeenCalledTimes(1);
		expect(approved.assignments).toMatchObject([
			{ ownerTediId: cto.ownerTediId, status: "queued" },
			{ ownerTediId: cmo.ownerTediId, status: "approved" },
			{ ownerTediId: "tedi-cpo", status: "approved" },
		]);
		const [first, second, third] = approved.assignments;
		expect(
			(await db.read(workItemRelations)).map(
				({ relationType, fromWorkItemId, toWorkItemId }) => [
					relationType,
					fromWorkItemId,
					toWorkItemId,
				],
			),
		).toEqual(
			expect.arrayContaining([
				["blocks", first!.workItemId, second!.workItemId],
				["blocks", second!.workItemId, third!.workItemId],
			]),
		);
	});

	it("defers a dependent listed before its blocker and reuses their Work on re-approval", async () => {
		const { db, client, delegateRunner } = await setupPlanTest();
		const runId = "home-plan-deps-reordered";
		await seedDependencyPlanRun(db, {
			runId,
			assignments: [cmo, cto],
			dependencies: [ctoBlocksCmo],
		});
		const approval = { runId, assignmentIds: [cmo.id, cto.id] };

		const approved = await client.approvePlanAssignments(approval);
		expect(
			delegateRunner.mock.calls.map(([call]) => call.delegateToTediId),
		).toEqual([cto.ownerTediId]);
		const dependent = approved.assignments.find(
			(item) => item.ownerTediId === cmo.ownerTediId,
		);
		const blocker = approved.assignments.find(
			(item) => item.ownerTediId === cto.ownerTediId,
		);
		expect(dependent).toMatchObject({ status: "approved", childRunId: null });

		await client.approvePlanAssignments(approval);
		expect((await db.read(workItems)).map((item) => item.id).sort()).toEqual(
			[blocker!.workItemId, dependent!.workItemId].sort(),
		);
		expect(await db.read(workItemRelations)).toMatchObject([
			{
				relationType: "blocks",
				fromWorkItemId: blocker!.workItemId,
				toWorkItemId: dependent!.workItemId,
			},
		]);
	});

	it("keeps both assignments from dispatching when a stored plan contains a cycle", async () => {
		const { db, client, delegateRunner } = await setupPlanTest();
		const runId = "home-plan-deps-cycle";
		await seedDependencyPlanRun(db, {
			runId,
			assignments: [cto, cmo],
			dependencies: [
				ctoBlocksCmo,
				{
					fromOwnerTediId: cmo.ownerTediId,
					toOwnerTediId: cto.ownerTediId,
					reason: "CTO waits on CMO.",
				},
			],
		});

		const approved = await client.approvePlanAssignments({ runId });
		expect(approved.assignments.map((item) => item.status)).toEqual([
			"approved",
			"approved",
		]);
		expect(delegateRunner).not.toHaveBeenCalled();
	});

	it("keeps separate failure comments for two child runs on the same Work Item", async () => {
		const { db, context, client } = await setupPlanTest();
		const homeRunId = "home-plan-retry";
		await seedTwoOwnerPlanRun(db, homeRunId);
		const approved = await client.approvePlanAssignments({ runId: homeRunId });
		await Promise.all(context.waitUntilPromises);
		const assignment = approved.assignments[0]!;

		const recordFailure = (childRunId: string, preview: string) =>
			recordHomePlanAssignmentCompletion(context, {
				assignment: {
					assignment: { ...assignment, childRunId },
					latestEventAt: null,
					latestEventKind: undefined,
					preview,
					previousStatus: "queued",
					status: "failed",
					terminalAt: "2026-06-06T08:02:00.000Z",
				},
				conversationId: "home:test",
				homeRunId,
				organizationId: context.apiKey!.organizationId!,
			});

		await recordFailure(assignment.childRunId!, "First failure");
		await recordFailure("retried-child", "Second failure");
		await recordFailure("retried-child", "Second failure");

		const comments = (await db.read(workItemComments)).filter(
			(comment) =>
				comment.workItemId === assignment.workItemId &&
				comment.metadata?.childRunStatus === "failed",
		);
		expect(comments).toHaveLength(2);
		expect(comments).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					body: expect.stringContaining("First failure"),
					metadata: expect.objectContaining({
						childRunId: assignment.childRunId,
					}),
				}),
				expect.objectContaining({
					body: expect.stringContaining("Second failure"),
					metadata: expect.objectContaining({ childRunId: "retried-child" }),
				}),
			]),
		);
	});

	it("reconciles child completions once and leaves Home active to synthesize the result", async () => {
		const { db, context, client } = await setupPlanTest();
		const runId = "home-plan-terminal-1";
		const conversationId = "home:test";
		await seedTwoOwnerPlanRun(db, runId);
		const approved = await client.approvePlanAssignments({ runId });
		await Promise.all(context.waitUntilPromises);

		for (const assignment of approved.assignments) {
			await db.seed(tediRuntimeEvents, [
				childRuntimeEvent({
					createdAt: "2026-06-06T08:02:00.000Z",
					id: `completion:${assignment.ownerTediId}`,
					kind: "run.completed",
					payload: {
						status: "completed",
						content: `Evidence from ${assignment.ownerTediId}.`,
					},
					runId: assignment.childRunId!,
					tediId: assignment.ownerTediId,
				}),
			]);
		}

		const { runSet } = await client.readRunSet({ conversationId, limit: 10 });
		expect(runSet.runs.find((run) => run.id === runId)).toMatchObject({
			status: "running",
			metadata: {
				homePlan: {
					status: "completed",
					assignments: [{ status: "completed" }, { status: "completed" }],
				},
			},
		});
		expect(
			(await db.read(workAttempts)).map((attempt) => attempt.runtimeState),
		).toEqual(["finished", "finished"]);
		for (const { ownerTediId } of approved.assignments) {
			expect(await db.read(kernelRuntimeEvents)).toContainEqual(
				expect.objectContaining({
					delegatedTediId: ownerTediId,
					payload: expect.objectContaining({
						content: expect.stringContaining(`Evidence from ${ownerTediId}.`),
					}),
				}),
			);
		}

		await client.readRunSet({ conversationId, limit: 10 });
		expect(
			(await db.read(workItemComments)).filter((comment) =>
				comment.id.includes(":home-plan-terminal:completed"),
			),
		).toHaveLength(2);
		const { messages } = await client.readMessages({
			conversationId,
			limit: 20,
		});
		expect(
			messages.some((message) =>
				/:(async-completion|plan-convergence):assistant$/.test(message.id),
			),
		).toBe(false);
	});
});
