import * as pgTables from "@tedix/db/schema-pg/core";
import "./__tests__/kernel-runtime-work-mocks";
import { reconcileInboxWakeRuns } from "./kernel-runtime/inbox-wake-reconcile";
import { describe, expect, it, vi } from "vite-plus/test";
import * as homePlan from "./kernel/home-plan";
import { kernelRuntimeTestHooks } from "./kernel-runtime/kernel-test-hooks";
import {
	ORG_ID,
	normalizeKernelRuntimeRunInsert,
	normalizeWorkItemInsert,
	runningWorkAttempt,
	createKernelRuntimeDb,
	createContext,
	createKernelRuntimeClient,
	childRuntimeEvent,
} from "./__tests__/kernel-runtime-db";

const childStatusRead = vi.hoisted(() => ({
	override: null as null | typeof homePlan.readChildRunStatusesForRunRows,
}));
vi.mock("./kernel/home-plan", async (importOriginal) => {
	const original = await importOriginal<typeof homePlan>();
	return {
		...original,
		readChildRunStatusesForRunRows: (
			...args: Parameters<typeof original.readChildRunStatusesForRunRows>
		) =>
			(childStatusRead.override ?? original.readChildRunStatusesForRunRows)(
				...args,
			),
	};
});

async function seedRun(
	db: Awaited<ReturnType<typeof createKernelRuntimeDb>>,
	id: string,
	fields: Partial<Parameters<typeof normalizeKernelRuntimeRunInsert>[0]> = {},
) {
	await db.seed(pgTables.kernelRuntimeRuns, [
		normalizeKernelRuntimeRunInsert({
			id,
			organizationId: ORG_ID,
			conversationId: `home:${id}`,
			status: "running",
			...fields,
		}),
	]);
}

describe("kernel runtime router: run-control", () => {
	it.each([
		{ userRole: "member", startedBy: "member-1" },
		{ userRole: "admin", startedBy: "another-user" },
	] as const)(
		"lets a $userRole stop a delegated run started by $startedBy",
		async ({ userRole, startedBy }) => {
			const db = await createKernelRuntimeDb();
			await seedRun(db, "delegated-run", {
				delegatedTediId: "tedi-cto",
				childRunId: "child",
				metadata: { redriveInput: { descopeUserId: startedBy } },
			});
			kernelRuntimeTestHooks.setChildStopperForTest(async () => ({
				attempted: true,
				outcome: "succeeded",
			}));
			const client = createKernelRuntimeClient({
				...createContext(db, { userSub: "member-1" }),
				apiKey: undefined,
				authType: "user",
				userRole,
			});
			expect(
				(await client.cancelRun({ runId: "delegated-run" })).run.status,
			).toBe("canceled");
		},
	);

	it.each(["another-user", null])(
		"denies a member stopping a run started by %s",
		async (startedBy) => {
			const db = await createKernelRuntimeDb();
			await seedRun(db, "other-run", {
				metadata: { redriveInput: { descopeUserId: startedBy } },
			});
			const client = createKernelRuntimeClient({
				...createContext(db, { userSub: "member-1" }),
				apiKey: undefined,
				authType: "user",
				userRole: "member",
			});
			await expect(
				client.cancelRun({ runId: "other-run" }),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
			expect((await db.read(pgTables.kernelRuntimeRuns))[0]?.status).toBe(
				"running",
			);
		},
	);

	it.each(["hang", "throw"])(
		"durably cancels when the delegated stop does %s",
		async (failure) => {
			const db = await createKernelRuntimeDb();
			await seedRun(db, "slow-cancel", {
				delegatedTediId: "tedi-cto",
				childRunId: "child-slow",
			});
			let reachedStop: () => void = () => {};
			const stopping = new Promise<void>((resolve) => {
				reachedStop = resolve;
			});
			kernelRuntimeTestHooks.setChildStopperForTest(async () => {
				reachedStop();
				if (failure === "throw") throw new Error("runtime disconnected");
				return new Promise(() => {});
			});
			vi.useFakeTimers();
			try {
				const result = createKernelRuntimeClient(createContext(db)).cancelRun({
					runId: "slow-cancel",
				});
				await stopping;
				await vi.advanceTimersByTimeAsync(3_001);
				const canceled = await result;
				expect(canceled.run.status).toBe("canceled");
				expect(await db.read(pgTables.kernelRuntimeEvents)).toContainEqual(
					expect.objectContaining({
						runId: "slow-cancel",
						kind: "run.canceled",
						runtimeMetadata: expect.objectContaining({
							delegatedChildStopOutcome: "failed",
						}),
					}),
				);
			} finally {
				vi.useRealTimers();
			}
		},
	);

	it("holds a child status read that outlives the cancel on waitUntil", async () => {
		const db = await createKernelRuntimeDb();
		await seedRun(db, "slow-status", {
			delegatedTediId: "tedi-cto",
			childRunId: "child-slow-status",
		});
		kernelRuntimeTestHooks.setChildStopperForTest(async () => ({
			attempted: true,
			outcome: "succeeded" as const,
		}));
		let settleRead: () => void = () => {};
		const read = new Promise<void>((resolve) => {
			settleRead = resolve;
		}).then(() => ({
			childRunStatuses: new Map<string, Record<string, unknown>>(),
			unavailableChildRunKeys: new Set<string>(),
		}));
		const { promise: reading, resolve: reachedRead } =
			Promise.withResolvers<void>();
		childStatusRead.override = () => {
			reachedRead();
			return read;
		};
		const context = createContext(db) as ReturnType<typeof createContext> & {
			waitUntilPromises: Promise<unknown>[];
		};
		vi.useFakeTimers();
		try {
			const result = createKernelRuntimeClient(context).cancelRun({
				runId: "slow-status",
			});
			await reading;
			await vi.advanceTimersByTimeAsync(3_001);
			expect((await result).run.status).toBe("canceled");
			let held = false;
			void Promise.all(context.waitUntilPromises).then(() => {
				held = true;
			});
			await vi.advanceTimersByTimeAsync(0);
			expect(held).toBe(false);
			settleRead();
			await vi.advanceTimersByTimeAsync(0);
			expect(held).toBe(true);
		} finally {
			childStatusRead.override = null;
			vi.useRealTimers();
		}
	});

	it("#3 steerRun forwards the instruction to a live delegated child and records the outcome", async () => {
		const db = await createKernelRuntimeDb();
		await seedRun(db, "home-steer-child-1", {
			delegatedTediId: "tedi-cto",
			childRunId: "child-steer-1",
			childConversationId: "agent:main:main",
			metadata: { workItemId: "delegation-work-1" },
		});
		const forwarder = vi.fn(async () => ({
			attempted: true,
			outcome: "succeeded" as const,
			childInjectRunId: "child-steer-inject-1",
		}));
		kernelRuntimeTestHooks.setChildSteerForwarderForTest(forwarder);
		const client = createKernelRuntimeClient(createContext(db));

		await client.steerRun({
			runId: "home-steer-child-1",
			instruction: "Prioritise the Acme migration evidence.",
		});

		expect(forwarder).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				delegatedTediId: "tedi-cto",
				childRunId: "child-steer-1",
				childConversationId: "agent:main:main",
				workItemId: "delegation-work-1",
				instruction: "Prioritise the Acme migration evidence.",
				homeRunId: "home-steer-child-1",
			}),
		);
		expect(
			(await db.read(pgTables.kernelRuntimeRuns))[0]?.metadata,
		).toMatchObject({
			delegatedChildSteer: { childInjectRunId: "child-steer-inject-1" },
		});
		expect(await db.read(pgTables.auditEvents)).toContainEqual(
			expect.objectContaining({
				action: "kernel.run.steered",
				resourceId: "home-steer-child-1",
				metadata: expect.objectContaining({
					delegatedChildSteerAttempted: true,
					delegatedChildSteerOutcome: "succeeded",
				}),
			}),
		);
	});

	it("#3 readRun surfaces the forwarded steering child result alongside the primary child", async () => {
		const db = await createKernelRuntimeDb();
		await seedRun(db, "home-steer-child-result-1", {
			status: "completed",
			delegatedTediId: "tedi-cto",
			childRunId: "child-steer-result-primary-1",
			preview: "Primary child result without steering context.",
			metadata: {
				delegatedChildSteer: {
					childInjectRunId: "child-steer-result-inject-1",
				},
			},
			completedAt: "2026-06-06T08:03:00.000Z",
		});
		await db.seed(pgTables.tediRuntimeEvents, [
			childRuntimeEvent({
				id: "runtime-steer-result-inject-message",
				kind: "message.completed",
				runId: "child-steer-result-inject-1",
				tediId: "tedi-cto",
				createdAt: "2026-06-06T08:03:10.000Z",
				payload: {
					role: "assistant",
					content: "Steering-aware result with Work Item evidence.",
				},
			}),
			childRuntimeEvent({
				id: "runtime-steer-result-inject-completed",
				kind: "run.completed",
				runId: "child-steer-result-inject-1",
				tediId: "tedi-cto",
				createdAt: "2026-06-06T08:03:10.000Z",
				payload: { status: "completed" },
			}),
		]);
		const client = createKernelRuntimeClient(createContext(db));

		await reconcileInboxWakeRuns(createContext(db), {
			organizationId: ORG_ID,
			childRunIds: ["child-steer-result-primary-1"],
		});
		const read = await client.readRun({ runId: "home-steer-child-result-1" });

		expect(read.run.status).toBe("completed");
		expect(read.run.metadata).toMatchObject({
			childRunPreview: "Primary child result without steering context.",
			delegatedChildSteerResult: {
				childRunId: "child-steer-result-inject-1",
				status: "completed",
				preview: "Steering-aware result with Work Item evidence.",
			},
		});
	});

	it("#3 steerRun records a failed child forward but never blocks the parent steer", async () => {
		const db = await createKernelRuntimeDb();
		await seedRun(db, "home-steer-child-fail-1", {
			delegatedTediId: "tedi-cto",
			childRunId: "child-steer-fail-1",
			childConversationId: "agent:main:main",
		});
		kernelRuntimeTestHooks.setChildSteerForwarderForTest(async () => ({
			attempted: true,
			outcome: "failed",
			error: "child runtime unreachable",
		}));
		const client = createKernelRuntimeClient(createContext(db));

		const steered = await client.steerRun({
			runId: "home-steer-child-fail-1",
			instruction: "Switch to the fallback plan.",
		});

		expect(steered.run.status).toBe("running");
		expect(await db.read(pgTables.kernelRuntimeEvents)).toContainEqual(
			expect.objectContaining({
				kind: "message.received",
				runId: "home-steer-child-fail-1",
				payload: expect.objectContaining({
					content: "Switch to the fallback plan.",
				}),
				runtimeMetadata: expect.objectContaining({
					delegatedChildSteerOutcome: "failed",
					delegatedChildSteerError: "child runtime unreachable",
				}),
			}),
		);
	});

	it("#3 cancelRun cascades the stop to a live delegated child and records the outcome", async () => {
		const db = await createKernelRuntimeDb();
		await seedRun(db, "home-cancel-child-1", {
			metadata: {
				childRunStatus: "running",
				childRunPreview: "child still working",
			},
			delegatedTediId: "tedi-cto",
			childRunId: "child-cancel-1",
			childConversationId: "agent:main:main",
		});
		const stopper = vi.fn(async () => ({
			attempted: true,
			outcome: "succeeded" as const,
		}));
		kernelRuntimeTestHooks.setChildStopperForTest(stopper);
		const client = createKernelRuntimeClient(createContext(db));

		const canceled = await client.cancelRun({
			runId: "home-cancel-child-1",
			reason: "operator aborted the delegation",
		});

		const read = await client.readRun({ runId: "home-cancel-child-1" });
		expect(read.run).toMatchObject({
			status: "canceled",
			completedAt: expect.any(String),
			updatedAt: canceled.run.updatedAt,
			progress: { current: 100, label: "Stopped" },
			metadata: {
				childRunPreview:
					"Stopped. You can ask me to try again when you're ready.",
			},
		});
		expect(stopper).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				delegatedTediId: "tedi-cto",
				childRunId: "child-cancel-1",
				childConversationId: "agent:main:main",
				reason: "operator aborted the delegation",
			}),
		);
		expect(await db.read(pgTables.auditEvents)).toContainEqual(
			expect.objectContaining({
				action: "kernel.run.canceled",
				resourceId: "home-cancel-child-1",
				metadata: expect.objectContaining({
					delegatedChildStopAttempted: true,
					delegatedChildStopOutcome: "succeeded",
				}),
			}),
		);
	});

	it("stamps abort intent before stopping either delegated child, even if one stop fails", async () => {
		const db = await createKernelRuntimeDb();
		const runId = "parent";
		const primaryId = "primary";
		const steeringId = "steering";
		await seedRun(db, runId, {
			delegatedTediId: "tedi-cto",
			childRunId: primaryId,
			metadata: { delegatedChildSteer: { childInjectRunId: steeringId } },
		});
		await db.admitSubmissions(runId, primaryId, steeringId);
		const stopCalls: { childRunId: string; stamped: string[] }[] = [];
		kernelRuntimeTestHooks.setChildStopperForTest(async ({ childRunId }) => {
			stopCalls.push({
				childRunId,
				stamped: (await db.submissionAbortStamps())
					.map((stamp) => stamp.submissionId)
					.sort(),
			});
			return childRunId === steeringId
				? {
						attempted: true,
						outcome: "failed",
						error: "steer runtime reconnecting",
					}
				: { attempted: true, outcome: "succeeded" };
		});
		const client = createKernelRuntimeClient(createContext(db));

		const canceled = await client.cancelRun({ runId });

		expect(canceled.run.status).toBe("canceled");
		const stamped = ["sub:parent", "sub:primary", "sub:steering"];
		expect(stopCalls).toHaveLength(2);
		expect(stopCalls).toEqual(
			expect.arrayContaining([
				{ childRunId: primaryId, stamped },
				{ childRunId: steeringId, stamped },
			]),
		);
		expect(canceled.run.metadata).toMatchObject({
			delegatedChildStop: { outcome: "failed" },
			delegatedChildStops: expect.arrayContaining([
				expect.objectContaining({
					childRunId: primaryId,
					outcome: "succeeded",
				}),
				expect.objectContaining({ childRunId: steeringId, outcome: "failed" }),
			]),
		});
	});

	it("cancelRun aborts the organization KernelDO's turn after the run row is durably canceled", async () => {
		const db = await createKernelRuntimeDb();
		await seedRun(db, "home-cancel-do-1");
		const cancelTurnCalls: Array<{
			doId: string;
			runId: string;
			statusAtCall: string | undefined;
		}> = [];
		const fakeKernelNamespace = {
			idFromName: (name: string) => name,
			get: (doId: string) => ({
				cancelTurn: async (runId: string) => {
					const row = (await db.read(pgTables.kernelRuntimeRuns)).find(
						(run) => run.id === runId,
					);
					cancelTurnCalls.push({ doId, runId, statusAtCall: row?.status });
					return true;
				},
			}),
		};
		const client = createKernelRuntimeClient(
			createContext(db, { env: { KERNEL: fakeKernelNamespace } }),
		);

		const canceled = await client.cancelRun({ runId: "home-cancel-do-1" });

		expect(canceled.run.status).toBe("canceled");
		expect(cancelTurnCalls).toEqual([
			{ doId: ORG_ID, runId: "home-cancel-do-1", statusAtCall: "canceled" },
		]);
	});

	it("cancelRun stays fail-soft when the DO turn-canceler throws — the run still settles canceled", async () => {
		const db = await createKernelRuntimeDb();
		await seedRun(db, "home-cancel-do-2");
		kernelRuntimeTestHooks.setDoTurnCancelerForTest(async () => {
			throw new Error("DO unreachable — simulated");
		});
		const client = createKernelRuntimeClient(createContext(db));

		const canceled = await client.cancelRun({ runId: "home-cancel-do-2" });

		expect(canceled.run.status).toBe("canceled");
	});

	it("cancels without a child and keeps a technical stop reason out of the reply", async () => {
		const db = await createKernelRuntimeDb();
		await seedRun(db, "home-cancel-stamp-solo");
		await db.admitSubmissions("home-cancel-stamp-solo");
		const stopper = vi.fn(async () => ({
			attempted: true,
			outcome: "succeeded" as const,
		}));
		kernelRuntimeTestHooks.setChildStopperForTest(stopper);
		const client = createKernelRuntimeClient(createContext(db));

		const runId = "home-cancel-stamp-solo";
		const reason =
			"Cost containment: work-order budget exceeded; schema failures";
		const canceled = await client.cancelRun({ runId, reason });
		expect(canceled.run.metadata?.cancelReason).toBe(reason);
		const read = await client.readRun({ runId });
		expect(read.run.metadata?.childRunPreview).toBe(
			"I stopped because this was taking much longer than expected. Want me to continue?",
		);
		expect(
			(await db.submissionAbortStamps()).map((s) => s.submissionId),
		).toEqual(["sub:home-cancel-stamp-solo"]);
		expect(stopper).not.toHaveBeenCalled();
	});

	it("cancelRun immediately settles the active attempt on a reused Work Item", async () => {
		const db = await createKernelRuntimeDb();
		const homeRunId = "home-cancel-reused-work-item-1";
		const childRunId = "child-cancel-reused-work-item-1";
		const workItemId = "wi-cancel-reused-work-item-1";
		await seedRun(db, homeRunId, {
			delegatedTediId: "tedi-cto",
			childRunId,
			metadata: { workItemId },
		});
		await db.seed(pgTables.workItems, [
			normalizeWorkItemInsert({
				id: workItemId,
				orgId: ORG_ID,
				title: "Reusable graph task",
				disposition: "accepted",
				accountableOwnerType: "tedi",
				accountableOwnerId: "tedi-cto",
				sourceIntentId: "original-operator-intent",
				sourceSessionKey: "operator-session",
				metadata: {
					canonicalWorkItemReuse: true,
					homeRunId,
					childRunId,
				},
				createdAt: "2026-06-06T07:00:00.000Z",
			}),
		]);
		await db.seed(pgTables.workAttempts, [
			runningWorkAttempt(workItemId, "tedi-cto", childRunId),
		]);
		kernelRuntimeTestHooks.setChildStopperForTest(async () => ({
			attempted: true,
			outcome: "succeeded",
		}));
		const client = createKernelRuntimeClient(createContext(db));

		await client.cancelRun({
			runId: homeRunId,
			reason: "operator preserves task for retry",
		});

		expect(
			(await db.read(pgTables.workAttempts)).find(
				(attempt) => attempt.workItemId === workItemId,
			),
		).toMatchObject({
			runtimeState: "cancelled",
			outcome: "cancelled",
			executorId: "tedi-cto",
		});
	});

	it("#3 cancelRun carries completed steering proof into the canceled Work Item disposition", async () => {
		const db = await createKernelRuntimeDb();
		const homeRunId = "home-cancel-steer-proof-1";
		const childRunId = "child-cancel-steer-proof-primary-1";
		const steerRunId = "child-cancel-steer-proof-inject-1";
		const workItemId = "wi-cancel-steer-proof-1";
		await seedRun(db, homeRunId, {
			conversationId: "home:cancel-steer-proof",
			delegatedTediId: "tedi-cto",
			childRunId,
			metadata: {
				workItemId,
				delegatedChildSteer: {
					childInjectRunId: steerRunId,
				},
			},
		});
		await db.seed(pgTables.workItems, [
			normalizeWorkItemInsert({
				id: workItemId,
				orgId: ORG_ID,
				title: "Cancel steer proof",
				disposition: "accepted",
				accountableOwnerType: "tedi",
				accountableOwnerId: "tedi-cto",
				sourceIntentId: childRunId,
				sourceSessionKey: "home:cancel-steer-proof",
				metadata: { homeRunId, delegatedTediId: "tedi-cto" },
				createdAt: "2026-06-06T08:00:00.000Z",
			}),
		]);
		await db.seed(pgTables.workAttempts, [
			runningWorkAttempt(workItemId, "tedi-cto", childRunId),
		]);
		await db.seed(pgTables.tediRuntimeEvents, [
			childRuntimeEvent({
				id: "runtime-primary-started",
				kind: "run.started",
				runId: childRunId,
				tediId: "tedi-cto",
				createdAt: "2026-06-06T08:01:00.000Z",
				payload: { status: "queued" },
			}),
			childRuntimeEvent({
				id: "runtime-primary-context",
				kind: "context.injected",
				runId: childRunId,
				tediId: "tedi-cto",
				createdAt: "2026-06-06T08:01:30.000Z",
				payload: { source: "compiled-directives" },
			}),
		]);
		const steeringProofEvents = [
			childRuntimeEvent({
				id: "runtime-steer-proof-message",
				kind: "message.completed",
				runId: steerRunId,
				tediId: "tedi-cto",
				createdAt: "2026-06-06T08:02:00.000Z",
				payload: {
					role: "assistant",
					content:
						"Stopped. request_workstation was not reached and repo_commit was not reached.",
				},
			}),
			childRuntimeEvent({
				id: "runtime-steer-proof-completed",
				kind: "run.completed",
				runId: steerRunId,
				tediId: "tedi-cto",
				createdAt: "2026-06-06T08:03:00.000Z",
				payload: { status: "completed" },
			}),
		];
		kernelRuntimeTestHooks.setChildStopperForTest(async () => ({
			attempted: true,
			outcome: "succeeded",
		}));
		const client = createKernelRuntimeClient(createContext(db));

		await client.cancelRun({
			runId: homeRunId,
			reason: "operator stopped before the steering proof arrived",
		});
		await db.seed(pgTables.tediRuntimeEvents, [...steeringProofEvents]);
		await reconcileInboxWakeRuns(createContext(db), {
			organizationId: ORG_ID,
			childRunIds: [childRunId],
		});
		await client.readRun({ runId: homeRunId });

		const terminalComment = (await db.read(pgTables.workItemComments)).find(
			(comment) => comment.id === `${workItemId}:terminal:canceled`,
		);
		expect(terminalComment).toMatchObject({
			body: expect.stringContaining("Latest steering evidence"),
			metadata: expect.objectContaining({
				childRunId,
				childRunStatus: "canceled",
				hasProof: false,
				steeringProof: expect.objectContaining({
					childRunId: steerRunId,
					hasProof: true,
					transcriptPreview: expect.stringContaining(
						"repo_commit was not reached",
					),
				}),
			}),
		});
		expect(
			(await db.read(pgTables.workItems)).find(
				(item) => item.id === workItemId,
			),
		).toMatchObject({
			disposition: "cancelled",
		});
	});

	it("#3 cancelRun reconciles an already-terminal delegated child instead of overwriting it", async () => {
		const db = await createKernelRuntimeDb();
		const homeRunId = "home-cancel-child-terminal-race-1";
		const childRunId = "child-cancel-terminal-race-1";
		const workItemId = "wi-cancel-terminal-race-1";
		await seedRun(db, homeRunId, {
			conversationId: "home:cancel-child-terminal-race",
			delegatedTediId: "tedi-cto",
			childRunId,
			metadata: { workItemId },
		});
		await db.seed(pgTables.workItems, [
			normalizeWorkItemInsert({
				id: workItemId,
				orgId: ORG_ID,
				title: "Cancel race proof",
				disposition: "accepted",
				accountableOwnerType: "tedi",
				accountableOwnerId: "tedi-cto",
				sourceIntentId: childRunId,
				sourceSessionKey: "home:cancel-child-terminal-race",
				metadata: { homeRunId, delegatedTediId: "tedi-cto" },
				createdAt: "2026-06-06T08:00:00.000Z",
			}),
		]);
		await db.seed(pgTables.workAttempts, [
			runningWorkAttempt(workItemId, "tedi-cto", childRunId),
		]);
		await db.seed(pgTables.tediRuntimeEvents, [
			childRuntimeEvent({
				id: "runtime-cancel-race-message",
				kind: "message.completed",
				runId: childRunId,
				tediId: "tedi-cto",
				createdAt: "2026-06-06T08:02:00.000Z",
				payload: {
					role: "assistant",
					content: "Completed CTO patch proposal with proof text.",
				},
			}),
			childRuntimeEvent({
				id: "runtime-cancel-race-completed",
				kind: "run.completed",
				runId: childRunId,
				tediId: "tedi-cto",
				createdAt: "2026-06-06T08:03:00.000Z",
				payload: { status: "completed" },
			}),
		]);
		const stopper = vi.fn(async () => ({
			attempted: true,
			outcome: "succeeded" as const,
		}));
		kernelRuntimeTestHooks.setChildStopperForTest(stopper);
		const client = createKernelRuntimeClient(createContext(db));

		const result = await client.cancelRun({
			runId: homeRunId,
			reason: "operator canceled after child completed",
		});

		expect(result.run.status).toBe("completed");
		expect(stopper).not.toHaveBeenCalled();
		const read = await client.readRun({ runId: homeRunId });
		expect(read.run.status).toBe("completed");
		expect(
			(await db.read(pgTables.kernelRuntimeEvents)).some(
				(event) => event.kind === "run.canceled" && event.runId === homeRunId,
			),
		).toBe(false);
		expect(
			(await db.read(pgTables.auditEvents)).some(
				(row) =>
					(row as Record<string, unknown>).action === "kernel.run.canceled" &&
					(row as Record<string, unknown>).resourceId === homeRunId,
			),
		).toBe(false);
		expect(
			(await db.read(pgTables.workAttempts)).find(
				(attempt) => attempt.workItemId === workItemId,
			),
		).toMatchObject({
			runtimeState: "finished",
			outcome: "succeeded",
		});
		expect(
			(await db.read(pgTables.workItemComments)).find(
				(comment) => comment.id === `${workItemId}:terminal:completed`,
			),
		).toMatchObject({
			metadata: expect.objectContaining({
				childRunStatus: "completed",
				hasProof: true,
			}),
		});
	});

	it("#3 run-set reconcile stops a still-running delegated child of an already-canceled parent (post-cancel race)", async () => {
		const db = await createKernelRuntimeDb();
		const childRunId = "tedi-cto:mcp:home-cancel-race-1_auto_tedi-cto";
		await seedRun(db, "home-cancel-race-1", {
			conversationId: "home:cancel-race",
			status: "canceled",
			delegatedTediId: "tedi-cto",
			childRunId,
			childConversationId: "agent:main:delegation-x",
			// The child was linked after cancellation, so no stop was recorded.
			metadata: { delegatedChildStop: null },
			completedAt: "2026-06-06T08:00:30.000Z",
		});
		await db.seed(pgTables.tediRuntimeEvents, [
			childRuntimeEvent({
				createdAt: "2026-06-06T08:01:00.000Z",
				id: "child-cancel-race-started",
				kind: "run.started",
				payload: { status: "running" },
				runId: childRunId,
				tediId: "tedi-cto",
			}),
		]);
		const stopper = vi.fn(async () => ({
			attempted: true,
			outcome: "succeeded" as const,
		}));
		kernelRuntimeTestHooks.setChildStopperForTest(stopper);
		const client = createKernelRuntimeClient(createContext(db));

		const runSet = await client.readRunSet({
			conversationId: "home:cancel-race",
			limit: 10,
		});
		const run = runSet.runSet.runs.find(
			(candidate) => candidate.id === "home-cancel-race-1",
		);
		expect(run?.status).toBe("canceled");
		await client.readRunSet({ conversationId: "home:cancel-race", limit: 10 });
		expect(stopper).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				delegatedTediId: "tedi-cto",
				childRunId,
				childConversationId: "agent:main:delegation-x",
			}),
		);
	});

	it.each([
		{ childRunStatus: "completed", stopReason: undefined },
		{ childRunStatus: "partial", stopReason: "step_ceiling" },
	])(
		"#3 run-set reconcile skips stopping a $childRunStatus child of a canceled parent",
		async ({ childRunStatus, stopReason }) => {
			const db = await createKernelRuntimeDb();
			const childRunId = "tedi-cto:mcp:home-cancel-settled-1_auto_tedi-cto";
			await seedRun(db, "home-cancel-settled-1", {
				conversationId: "home:cancel-settled",
				status: "canceled",
				delegatedTediId: "tedi-cto",
				childRunId,
				childConversationId: "agent:main:delegation-y",
				metadata: { delegatedChildStop: null },
				completedAt: "2026-06-06T08:00:30.000Z",
			});
			await db.seed(pgTables.tediRuntimeEvents, [
				childRuntimeEvent({
					createdAt: "2026-06-06T08:01:00.000Z",
					id: "child-cancel-settled-message",
					kind: "message.completed",
					payload: { role: "assistant", content: "Done before the cancel." },
					runId: childRunId,
					tediId: "tedi-cto",
				}),
				childRuntimeEvent({
					createdAt: "2026-06-06T08:01:01.000Z",
					id: "child-cancel-settled-completed",
					kind: "run.completed",
					payload: { status: "completed", stopReason },
					runId: childRunId,
					tediId: "tedi-cto",
				}),
			]);
			const stopper = vi.fn(async () => ({
				attempted: true,
				outcome: "succeeded" as const,
			}));
			kernelRuntimeTestHooks.setChildStopperForTest(stopper);
			const client = createKernelRuntimeClient(createContext(db));

			await client.readRunSet({
				conversationId: "home:cancel-settled",
				limit: 10,
			});

			expect(stopper).not.toHaveBeenCalled();
			const row = (await db.read(pgTables.kernelRuntimeRuns)).find(
				(candidate) => candidate.id === "home-cancel-settled-1",
			);
			expect(
				(row?.metadata as Record<string, unknown> | null)
					?.canceledChildStopReconcile,
			).toMatchObject({
				attempted: false,
				outcome: "skipped",
				childRunStatus,
			});
		},
	);

	it("#5 surfaces intermediate child progress as an idempotent work-card event without polluting the transcript", async () => {
		const db = await createKernelRuntimeDb();
		const client = createKernelRuntimeClient(createContext(db));
		kernelRuntimeTestHooks.setDelegateRunnerForTest(async (input) => ({
			childConversationId: "agent:main:main",
			childRunId: input.childRunId,
			status: "queued",
		}));

		await client.enqueueMessage({
			conversationId: "home:progress",
			content: "Ask Echo to keep working",
			delegateToTediId: "tedi-echo",
			idempotencyKey: "home-progress-1",
		});
		const childRunId = "tedi-echo:mcp:home-progress-1_delegate_tedi-echo";
		// A non-terminal child advance: the worker started and emitted a streaming
		// delta, but has not completed.
		await db.seed(pgTables.tediRuntimeEvents, [
			childRuntimeEvent({
				createdAt: "2026-06-06T08:01:00.000Z",
				id: "child-progress-started",
				kind: "run.started",
				payload: { status: "running" },
				runId: childRunId,
				tediId: "tedi-echo",
			}),
			childRuntimeEvent({
				createdAt: "2026-06-06T08:02:00.000Z",
				delta: "Halfway through the migration audit.",
				id: "child-progress-delta",
				kind: "message.delta",
				payload: {
					status: "running",
					content: "Halfway through the migration audit.",
				},
				runId: childRunId,
				tediId: "tedi-echo",
			}),
		]);

		await client.readRunSet({ conversationId: "home:progress", limit: 10 });
		await client.readRunSet({ conversationId: "home:progress", limit: 10 });
		const progressEvents = (await db.read(pgTables.kernelRuntimeEvents)).filter(
			(event) =>
				event.kind === "message.delta" && event.runId === "home-progress-1",
		);
		expect(progressEvents).toHaveLength(1);
		expect(progressEvents[0]).toMatchObject({
			childRunId,
			runtimeMetadata: { asyncProgress: true, childRunStatus: "streaming" },
		});

		// The progress event never reaches the Home chat transcript.
		const messages = await client.readMessages({
			conversationId: "home:progress",
			limit: 50,
		});
		expect(
			messages.messages.some((message) =>
				typeof message.content === "string"
					? message.content.includes("Halfway through the migration audit.")
					: false,
			),
		).toBe(false);
	});
});
