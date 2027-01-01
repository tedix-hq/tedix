import {
	kernelRuntimeEvents,
	kernelRuntimeRuns,
	kernelConversations,
} from "@tedix/db/schema-pg/tables/kernel";
import { policyPacks } from "@tedix/db/schema-pg/tables/organizations";
import { tediApprovalRequests, tedis } from "@tedix/db/schema-pg/tables/tedis";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";
import { remainingKernelTurnBudgetMs } from "./kernel-runtime/operator-commands";
import { kernelRuntimeTestHooks } from "./kernel-runtime/kernel-test-hooks";

import {
	ORG_ID,
	NATIVE_EXECUTION_REQUIREMENT,
	WORKSTATION_EXECUTION_REQUIREMENT,
	type PolicyPackRow,
	createKernelRuntimeDb,
	createContext,
	createKernelRuntimeClient,
	seedTwoOwnerPlanRun,
} from "./__tests__/kernel-runtime-db";

// The write planner is stubbed here, so these cases choose no planning model.
vi.mock("./kernel/llm", async (importOriginal) => ({
	...(await importOriginal<typeof import("./kernel/llm")>()),
	configuredKernelPlanningModel: async () => null,
}));

type KernelStub = Parameters<typeof kernelRuntimeTestHooks.setKernelForTest>[0];
type TestContext = BaseContext & { waitUntilPromises: Promise<unknown>[] };

afterEach(() => {
	kernelRuntimeTestHooks.setKernelForTest(null);
	kernelRuntimeTestHooks.setKernelTurnSoftDeadlineForTest(null);
	kernelRuntimeTestHooks.setDelegateRunnerForTest(null);
	kernelRuntimeTestHooks.setKernelWriteProposalPlannerForTest(null);
});

async function governanceDb(governancePolicy: Record<string, unknown>) {
	return createKernelRuntimeDb({
		policyPackRows: [
			{ definition: { governancePolicy }, status: "active" } as PolicyPackRow,
		],
	});
}

/** Route `enqueueMessage` through a fake KERNEL Durable Object. */
async function setupKernelDo(
	processTurn: (input: { runId: string }) => Promise<unknown>,
	db: Awaited<ReturnType<typeof createKernelRuntimeDb>> | undefined = undefined,
) {
	db ??= await createKernelRuntimeDb();
	const context = createContext(db) as TestContext;
	(context.env as Record<string, unknown>).KERNEL = {
		idFromName: vi.fn(() => "do-id"),
		get: vi.fn(() => ({ processTurn })),
	};
	const inlineKernel = vi.fn(async () => null);
	kernelRuntimeTestHooks.setKernelForTest(inlineKernel);
	return {
		db,
		context,
		inlineKernel,
		client: createKernelRuntimeClient(context),
	};
}

function stubDelegateRunner() {
	const delegateRunner = vi.fn(async (input: { childRunId: string }) => ({
		childConversationId: "agent:main:main",
		childRunId: input.childRunId,
		status: "queued" as const,
	}));
	kernelRuntimeTestHooks.setDelegateRunnerForTest(delegateRunner);
	return delegateRunner;
}

/** A kernel turn that routes the message to CPO with the given dispatch decision. */
function stubCpoDelegationKernel(
	decision: { canAutoDispatch: boolean; mode: string; reason: string },
	executionRequirement = NATIVE_EXECUTION_REQUIREMENT,
) {
	kernelRuntimeTestHooks.setKernelForTest(
		vi.fn(async () => ({
			assistantContent: "Dispatching CPO.",
			route: {
				routeKind: "delegate_tedi" as const,
				rationale: "CPO owns this.",
				risk: "low" as const,
				confidence: 0.95,
				effortClass: "embodied" as const,
				answer: null,
				targetTediId: "tedi-cpo",
				targetTediLabel: "CPO",
				toolIntent: null,
				workflowHint: null,
				clarifyingQuestion: null,
				evidenceExpectation: null,
			},
			delegation: {
				workOrder: {
					objective: "Handle task.",
					executionRequirement,
					outputContract: "Return result.",
					toolGuidance: [],
					boundaries: [],
					sourceContent: "Task content.",
					targetTediId: "tedi-cpo",
					targetTediLabel: "CPO",
				},
				decision,
			},
		})) as unknown as KernelStub,
	);
}

/** Minimal contract-valid result the fake DO stub returns. */
function doTurnResult(runId: string) {
	const at = "2026-06-10T08:00:00.000Z";
	return {
		idempotencyKey: runId,
		conversationId: "home:do",
		status: "completed" as const,
		run: {
			id: runId,
			organizationId: ORG_ID,
			conversationId: "home:do",
			status: "completed" as const,
			inputMessageId: `${runId}:input`,
			outputMessageId: `${runId}:assistant`,
			delegatedTediId: null,
			childRunId: null,
			startedAt: at,
			completedAt: at,
			createdAt: at,
			updatedAt: at,
			metadata: { source: "kernel.processTurn" },
		},
		assistantMessage: {
			id: `${runId}:assistant`,
			organizationId: ORG_ID,
			conversationId: "home:do",
			runId,
			role: "assistant" as const,
			status: "completed" as const,
			content: "FROM THE DO",
			createdAt: at,
			startedAt: at,
			completedAt: at,
		},
	};
}

/** A DO turn that stays pending until the test settles it. */
function pendingTurn() {
	const turn: {
		resolve: (value: ReturnType<typeof doTurnResult>) => void;
		reject: (reason: unknown) => void;
	} = { resolve: () => {}, reject: () => {} };
	const processTurn = vi.fn(
		() =>
			new Promise<ReturnType<typeof doTurnResult>>((resolve, reject) => {
				turn.resolve = resolve;
				turn.reject = reject;
			}),
	);
	return { turn, processTurn };
}

/** Let the post-ack `waitUntil` work and its timers settle. */
async function settleBackground(context: TestContext) {
	await Promise.all(context.waitUntilPromises);
	await new Promise((resolve) => setTimeout(resolve, 10));
}

describe("kernel enqueue response budget", () => {
	it("charges pre-DO work against the total in-band budget", () => {
		expect(remainingKernelTurnBudgetMs(1_000, 4_500, 10_000)).toBe(6_500);
		expect(remainingKernelTurnBudgetMs(1_000, 12_000, 10_000)).toBe(0);
	});

	it("does not create extra budget when the clock moves backwards", () => {
		expect(remainingKernelTurnBudgetMs(2_000, 1_000, 10_000)).toBe(10_000);
	});
});

describe("kernel DO integration (enqueueMessage kernel path)", () => {
	it("lands the ingress rows in one batch and writes nothing twice on replay", async () => {
		const { db, client } = await setupKernelDo(async (input) =>
			doTurnResult(input.runId),
		);
		await db.seed(kernelConversations, [
			{
				id: `${ORG_ID}:home:batched`,
				organizationId: ORG_ID,
				conversationId: "home:batched",
				lastMessageAt: "2026-06-06T08:00:00.000Z",
				messageCount: 1,
			},
		]);
		const batch = vi.spyOn(db, "batch");
		const message = {
			conversationId: "home:batched",
			content: "what changed today?",
			idempotencyKey: "home-batched-1",
		};

		await client.enqueueMessage(message);
		expect(batch).toHaveBeenCalledTimes(1);
		const ingress = (await db.read(kernelRuntimeEvents)).filter(
			(event) => event.runId === "home-batched-1",
		);
		expect(ingress.map((event) => event.kind)).toEqual([
			"message.received",
			"run.started",
			"submission.admitted",
		]);
		expect(ingress[1]?.causeEventId).toBe(ingress[0]?.id);

		await client.enqueueMessage(message);
		expect(
			(await db.read(kernelRuntimeEvents)).filter(
				(event) => event.runId === "home-batched-1",
			),
		).toHaveLength(3);
		expect((await db.read(kernelRuntimeRuns)).map((run) => run.id)).toEqual([
			"home-batched-1",
		]);
		const indexRows = (await db.read(kernelConversations)).filter(
			(row) => row.conversationId === "home:batched",
		);
		expect(indexRows).toHaveLength(1);
		expect(indexRows[0]?.messageCount).toBe(2);
	});

	it("issues the governance, allowlist and replay-probe reads together", async () => {
		const { db, client } = await setupKernelDo(
			async (input) => doTurnResult(input.runId),
			await governanceDb({ approvalTtlHours: 12 }),
		);

		// Hold the governance-policy read open and record every select issued
		// while it is pending: the allowlist (run metadata) and replay-probe
		// (event by id) reads must already be in flight, not wait in series.
		const { promise: policyGate, resolve: releasePolicy } =
			Promise.withResolvers<void>();
		const issuedWhileHeld: unknown[] = [];
		let held = false;
		const originalSelect = db.select.bind(db);
		db.select = ((selection?: Record<string, unknown>) => {
			const builder = originalSelect(selection);
			const from = builder.from.bind(builder);
			builder.from = (table: unknown) => {
				const result = from(table);
				if (table === policyPacks && !held) {
					held = true;
					const then = result.then.bind(result);
					result.then = ((onfulfilled, onrejected) =>
						policyGate.then(() =>
							then(onfulfilled, onrejected),
						)) as typeof result.then;
				} else if (held) {
					issuedWhileHeld.push(table);
				}
				return result;
			};
			return builder;
		}) as typeof db.select;

		const pending = client.enqueueMessage({
			conversationId: "home:parallel",
			content: "what changed today?",
			idempotencyKey: "home-parallel-1",
		});
		for (let tick = 0; tick < 20; tick += 1)
			await new Promise((resolve) => setTimeout(resolve, 0));
		expect(held).toBe(true);
		expect(issuedWhileHeld).toContain(kernelRuntimeRuns);
		expect(issuedWhileHeld).toContain(kernelRuntimeEvents);
		releasePolicy();
		await pending;
		expect((await db.read(kernelRuntimeRuns)).map((run) => run.id)).toEqual([
			"home-parallel-1",
		]);
	});

	it("acks immediately when the DO returns the async-dispatch sentinel", async () => {
		const processTurn = vi.fn(async () => ({ kernelAsyncDispatched: true }));
		const { db, client, inlineKernel } = await setupKernelDo(processTurn);

		const result = await client.enqueueMessage({
			conversationId: "home:do",
			content: "dump idea one",
			idempotencyKey: "home-async-1",
		});

		expect(processTurn).toHaveBeenCalledTimes(1);
		expect(result.status).toBe("queued");
		expect(result.run).toMatchObject({ id: "home-async-1", status: "running" });
		expect(result.assistantMessage).toBeUndefined();
		expect(inlineKernel).not.toHaveBeenCalled();
		expect((await db.read(kernelRuntimeRuns)).map((run) => run.id)).toEqual([
			"home-async-1",
		]);
	});

	it("falls back to the inline turn body when the DO stub throws", async () => {
		const { db, client } = await setupKernelDo(async () => {
			throw new Error("durable object unavailable");
		});
		const inlineKernel = vi.fn(async () => ({
			assistantContent: "INLINE FALLBACK",
			route: {
				modelRef: "azure-openai/answering-model",
				routeKind: "answer_directly" as const,
				rationale: "Direct answer.",
				risk: "low" as const,
				confidence: 0.9,
			},
		}));
		kernelRuntimeTestHooks.setKernelForTest(
			inlineKernel as unknown as KernelStub,
		);

		const result = await client.enqueueMessage({
			conversationId: "home:do",
			content: "what changed today?",
			idempotencyKey: "home-do-fallback-1",
		});

		expect(inlineKernel).toHaveBeenCalledTimes(1);
		expect(result.assistantMessage?.content).toBe("INLINE FALLBACK");
		expect((await db.read(kernelRuntimeRuns))[0]?.status).toBe("completed");
		expect((await db.read(kernelRuntimeRuns))[0]?.metadata).toMatchObject({
			modelRef: "azure-openai/answering-model",
			kernelRoute: { routeKind: "answer_directly" },
		});
	});

	it("acks a DO turn that outlives the soft deadline and ignores its late result", async () => {
		kernelRuntimeTestHooks.setKernelTurnSoftDeadlineForTest(25);
		const { turn, processTurn } = pendingTurn();
		const { db, context, client, inlineKernel } =
			await setupKernelDo(processTurn);

		const result = await client.enqueueMessage({
			conversationId: "home:do",
			content: "slow turn that outlives the soft deadline",
			idempotencyKey: "home-do-deadline-1",
		});

		// The output enum has no "running": the ack is "queued" with the real
		// run id so MCP task linkage (task.id = run.id) attaches, and the
		// kernel-owned metadata stays null until the DO patches it.
		expect(result.status).toBe("queued");
		expect(result.run).toMatchObject({
			id: "home-do-deadline-1",
			status: "running",
			completedAt: null,
			metadata: { kernelRoute: null, kernelEvidence: null },
		});
		expect(result.run.progress?.label).toBe("Running");
		expect(result.assistantMessage).toBeUndefined();
		expect(inlineKernel).not.toHaveBeenCalled();

		// The DO owns the turn after the ack: its late result writes nothing.
		const eventCountAtAck = (await db.read(kernelRuntimeEvents)).length;
		turn.resolve(doTurnResult("home-do-deadline-1"));
		await settleBackground(context);
		expect(inlineKernel).not.toHaveBeenCalled();
		expect(await db.read(kernelRuntimeEvents)).toHaveLength(eventCountAtAck);
		expect((await db.read(kernelRuntimeRuns)).map((run) => run.status)).toEqual(
			["running"],
		);
	});

	it.each([
		["running", false],
		["running", true],
		["completed", false],
		["canceled", false],
		["requires_approval", false],
	] as const)(
		"handles a late DO rejection without replay (status: %s, event inserts fail: %s)",
		async (statusAtRejection, failEventInserts) => {
			kernelRuntimeTestHooks.setKernelTurnSoftDeadlineForTest(25);
			const { turn, processTurn } = pendingTurn();
			const { db, context, client, inlineKernel } =
				await setupKernelDo(processTurn);

			const result = await client.enqueueMessage({
				conversationId: "home:do",
				content: "slow turn whose DO later fails",
				idempotencyKey: "home-do-late-error-1",
			});
			expect(result.status).toBe("queued");
			const eventIdsAtAck = new Set(
				(await db.read(kernelRuntimeEvents)).map(({ id }) => id),
			);
			await db.pg.update(kernelRuntimeRuns).set({ status: statusAtRejection });
			if (failEventInserts) {
				db.controls.kernelEventInsertError = new Error("event insert failed");
			}

			// The ack already told the caller to poll and the DO may have partly
			// completed the turn: report interruption, never replay inline.
			turn.reject(new Error("late durable object failure"));
			await settleBackground(context);
			expect(inlineKernel).not.toHaveBeenCalled();
			expect(processTurn).toHaveBeenCalledTimes(1);
			expect(await db.read(kernelRuntimeRuns)).toHaveLength(1);
			if (statusAtRejection !== "running") {
				expect(await db.read(kernelRuntimeEvents)).toHaveLength(
					eventIdsAtAck.size,
				);
				expect((await db.read(kernelRuntimeRuns))[0]?.status).toBe(
					statusAtRejection,
				);
				expect(await db.submissionSettleCalls()).toHaveLength(0);
				return;
			}
			expect((await db.read(kernelRuntimeRuns))[0]?.status).toBe("failed");
			expect((await db.read(kernelRuntimeRuns))[0]?.progressLabel).toBe(
				"Interrupted",
			);
			expect(await db.submissionSettleCalls()).toContainEqual({
				submissionId: "sub:home-do-late-error-1",
				outcome: "failed",
			});
			const interruptionEvents = (await db.read(kernelRuntimeEvents)).filter(
				({ id }) => !eventIdsAtAck.has(id),
			);
			if (failEventInserts) {
				expect(interruptionEvents).toHaveLength(0);
				return;
			}
			const kinds = interruptionEvents.map((event) => event.kind);
			expect(kinds).toContain("run.failed");
			expect(kinds).toContain("message.completed");
			expect(JSON.stringify(interruptionEvents)).not.toContain(
				"late durable object failure",
			);
		},
	);
});

describe("governance policy: fan-out cap and approval TTL", () => {
	const autoDispatch = {
		canAutoDispatch: true,
		mode: "auto",
		reason: "authorized",
	};

	it("fails the turn when maxDelegationsPerTurn=1 because the dispatch spawn fills the cap", async () => {
		const db = await governanceDb({ maxDelegationsPerTurn: 1 });
		const client = createKernelRuntimeClient(
			createContext(db, { userSub: "operator-1" }),
		);
		const delegateRunner = stubDelegateRunner();
		stubCpoDelegationKernel(autoDispatch);

		const result = await client.enqueueMessage({
			conversationId: "home:test",
			content: "Ask CPO to handle this task.",
			idempotencyKey: "fan-out-blocked-1",
		});

		expect(delegateRunner).not.toHaveBeenCalled();
		expect(result.status).toBe("failed");
		expect((await db.read(kernelRuntimeRuns))[0]?.status).toBe("failed");
		const error = (
			(await db.read(kernelRuntimeRuns))[0]?.metadata as {
				homeAutoDispatch?: { error?: string };
			}
		)?.homeAutoDispatch?.error;
		expect(error).toContain("fan-out cap reached");
		expect(error).toContain("counts the dispatch spawn itself");
		expect(error).toContain("fan out in waves");
	});

	it("dispatches one child when maxDelegationsPerTurn=2", async () => {
		const client = createKernelRuntimeClient(
			createContext(await governanceDb({ maxDelegationsPerTurn: 2 }), {
				userSub: "operator-1",
			}),
		);
		const delegateRunner = stubDelegateRunner();
		stubCpoDelegationKernel(autoDispatch);

		const result = await client.enqueueMessage({
			conversationId: "home:test",
			content: "Ask CPO to handle this.",
			idempotencyKey: "fan-out-allowed-1",
		});

		expect(delegateRunner).toHaveBeenCalledTimes(1);
		expect(result.status).toBe("queued");
		expect(result.run.status).toBe("queued");
	});

	it("records a boot_unavailable refusal without dispatching or opening an approval", async () => {
		const db = await createKernelRuntimeDb();
		const client = createKernelRuntimeClient(
			createContext(db, { userSub: "operator-1" }),
		);
		const delegateRunner = stubDelegateRunner();
		stubCpoDelegationKernel(
			{
				canAutoDispatch: false,
				mode: "boot_unavailable",
				reason:
					"target body is cold — no running body or warm workstation lease; refusing dispatch",
			},
			WORKSTATION_EXECUTION_REQUIREMENT,
		);

		await client.enqueueMessage({
			conversationId: "home:test",
			content: "Ask CPO to handle this task.",
			idempotencyKey: "boot-unavailable-1",
		});

		expect(delegateRunner).not.toHaveBeenCalled();
		expect(await db.read(tediApprovalRequests)).toHaveLength(0);
		const meta = (await db.read(kernelRuntimeRuns))[0]?.metadata as {
			homeDelegation?: { decision?: { mode?: string; reason?: string } };
			homeAutoDispatch?: unknown;
		};
		expect(meta?.homeDelegation?.decision?.mode).toBe("boot_unavailable");
		expect(meta?.homeDelegation?.decision?.reason).toContain("cold");
		expect(meta?.homeAutoDispatch ?? null).toBeNull();
	});

	// The plan approval itself takes one slot, leaving cap - 1 child dispatches.
	it("rejects a two-assignment plan approval when maxDelegationsPerTurn=2", async () => {
		const db = await governanceDb({ maxDelegationsPerTurn: 2 });
		const client = createKernelRuntimeClient(createContext(db));
		await seedTwoOwnerPlanRun(db, "fan-out-plan-cap-1");

		await expect(
			client.approvePlanAssignments({ runId: "fan-out-plan-cap-1" }),
		).rejects.toThrow(/fan-out cap reached/);
	});

	it("dispatches a two-assignment plan approval when maxDelegationsPerTurn=3", async () => {
		const db = await governanceDb({ maxDelegationsPerTurn: 3 });
		const context = createContext(db) as TestContext;
		const client = createKernelRuntimeClient(context);
		const delegateRunner = stubDelegateRunner();
		await seedTwoOwnerPlanRun(db, "fan-out-plan-ok-1");

		const approved = await client.approvePlanAssignments({
			runId: "fan-out-plan-ok-1",
		});

		await Promise.all(context.waitUntilPromises);
		expect(approved.assignments.map((a) => a.status)).toEqual([
			"queued",
			"queued",
		]);
		expect(delegateRunner).toHaveBeenCalledTimes(2);
	});

	it("sets the write approval expiry from approvalTtlHours", async () => {
		const db = await governanceDb({ approvalTtlHours: 48 });
		const client = createKernelRuntimeClient(
			createContext(db, { userSub: "operator-1" }),
		);
		const writeIntent = {
			appSlug: "globex",
			toolName: "update_invoice",
			args: { invoiceId: "42", status: "paid" },
			rationale: "Marking invoice 42 as paid.",
		};
		kernelRuntimeTestHooks.setKernelForTest(
			vi.fn(async () => ({
				assistantContent: "I'll update the invoice.",
				route: {
					routeKind: "propose_tool_write" as const,
					rationale: "Update invoice 42.",
					risk: "medium" as const,
					confidence: 0.85,
					effortClass: "cognitive" as const,
					answer: "Will update invoice 42 on globex.",
					targetTediId: null,
					targetTediLabel: null,
					toolIntent: {
						appSlug: "globex",
						capability: "update_invoice",
						connectionStatus: "connected" as const,
					},
					workflowHint: null,
					clarifyingQuestion: null,
					evidenceExpectation: null,
					writeIntent,
				},
			})) as unknown as KernelStub,
		);
		kernelRuntimeTestHooks.setKernelWriteProposalPlannerForTest(
			vi.fn(async () => writeIntent),
		);
		// A write approval needs an anchor tedi.
		await db.seed(tedis, [
			{
				runtimeStatus: null,
				displayName: "Anchor",
				id: "tedi-anchor",
				name: "Anchor",
				organizationId: ORG_ID,
				runtimeKind: "agent",
				slug: "anchor",
			},
		]);

		const result = await client.enqueueMessage({
			conversationId: "home:test",
			content: "Update invoice 42 to paid on globex.",
			idempotencyKey: "approval-ttl-test-1",
		});

		expect(result.status).toBe("requires_approval");
		const approval = (await db.read(tediApprovalRequests)).find(
			(row) => row.actionType === "home.tool_write",
		);
		const windowHours =
			(Date.parse(approval!.expiresAt) - Date.parse(approval!.createdAt)) /
			3_600_000;
		expect(windowHours).toBeCloseTo(48, 0);
	});
});
