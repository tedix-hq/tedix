import { eq } from "drizzle-orm";
import {
	kernelRuntimeRuns,
	kernelRuntimeEvents,
} from "@tedix/db/schema-pg/tables/kernel";
import { tediRuntimeEvents } from "@tedix/db/schema-pg/tables/tedis";
import "./__tests__/kernel-runtime-work-mocks";
import * as kernelRequestQueries from "@tedix/db/queries/kernel-requests/home";
import * as workItemReads from "@tedix/db/queries/work-items/work-item-reads";
import { describe, expect, it, vi } from "vite-plus/test";
import { receivedKernelRequest } from "../../kernel/request-coordinator";
import * as homeRequestReconciliation from "../../kernel/request-home-reconcile";
import * as kernelRequestPolicy from "../../kernel/request-policy";
import {
	ORG_ID,
	childRuntimeEvent,
	createContext,
	createKernelRuntimeClient,
	createKernelRuntimeDb,
	grantRow,
	isRuntimeEventSource,
	normalizeKernelRuntimeRunInsert,
} from "./__tests__/kernel-runtime-db";
import { reconcileInboxWakeRuns } from "./kernel-runtime/inbox-wake-reconcile";
import { kernelRuntimeTestHooks } from "./kernel-runtime/kernel-test-hooks";

const conversationId = "home:test";
const completedAt = "2026-06-06T08:05:01.000Z";

function isDelegationReply({ id }: { id: string | null }) {
	return id?.endsWith(":async-completion:assistant") ?? false;
}

async function runSetFixture(
	db: Awaited<ReturnType<typeof createKernelRuntimeDb>> | undefined = undefined,
) {
	db ??= await createKernelRuntimeDb();
	const context = createContext(db);
	const client = createKernelRuntimeClient(context);
	kernelRuntimeTestHooks.setDelegateRunnerForTest(async ({ childRunId }) => ({
		childConversationId: "agent:main:main",
		childRunId,
		status: "queued",
	}));
	return {
		db,
		context,
		client,
		enqueue: (runId: string, tediId = "tedi-echo") =>
			client.enqueueMessage({
				conversationId,
				content: "Check the requested data",
				delegateToTediId: tediId,
				idempotencyKey: runId,
			}),
		read: async () => (await client.readRunSet({ conversationId })).runSet,
	};
}

function childLedger(
	db: Awaited<ReturnType<typeof createKernelRuntimeDb>>,
	tediId: string,
	runId: string,
) {
	return {
		async push(
			kind: Parameters<typeof childRuntimeEvent>[0]["kind"],
			createdAt: string,
			payload?: Record<string, unknown>,
		) {
			await db.seed(tediRuntimeEvents, [
				childRuntimeEvent({
					id: `${runId}:${kind}`,
					tediId,
					runId,
					createdAt,
					kind,
					payload,
				}),
			]);
		},
		async finish(content: string) {
			await this.push("message.completed", "2026-06-06T08:05:00.000Z", {
				role: "assistant",
				content,
			});
			await this.push("run.completed", completedAt, { status: "completed" });
		},
	};
}

async function historicalDelegation(
	overrides: Partial<
		Parameters<typeof normalizeKernelRuntimeRunInsert>[0]
	> = {},
) {
	const db = await createKernelRuntimeDb();
	const row = normalizeKernelRuntimeRunInsert({
		id: "home-repair",
		organizationId: ORG_ID,
		conversationId,
		status: "completed",
		outputMessageId: "home-repair:async-completion:assistant",
		delegatedTediId: "tedi-echo",
		childRunId: "echo-repair",
		childConversationId: "agent:main:main",
		preview: "Rolling activity preview.",
		completedAt,
		...overrides,
	});
	await db.seed(kernelRuntimeRuns, [row]);
	const fixture = await runSetFixture(db);
	return {
		...fixture,
		row,
		wake: () =>
			reconcileInboxWakeRuns(fixture.context, {
				organizationId: ORG_ID,
				childRunIds: ["echo-repair"],
			}),
		replies: async () =>
			(await db.read(kernelRuntimeEvents)).filter(({ messageId }) =>
				isDelegationReply({ id: messageId }),
			),
	};
}

describe("kernel runtime router: run-sets", () => {
	it("pages only this conversation and tenant by newest update without overlap", async () => {
		const db = await createKernelRuntimeDb();
		for (const [id, minute, organizationId, conversation] of [
			["middle", 2, ORG_ID, conversationId],
			["oldest", 1, ORG_ID, conversationId],
			["newest", 3, ORG_ID, conversationId],
			["foreign-run", 4, "org-other", conversationId],
			["other-conversation", 5, ORG_ID, "home:other"],
		] as const) {
			await db.seed(kernelRuntimeRuns, [
				normalizeKernelRuntimeRunInsert({
					id,
					organizationId,
					conversationId: conversation,
					status: "completed",
					updatedAt: `2026-06-06T08:0${minute}:00.000Z`,
				}),
			]);
		}
		const client = createKernelRuntimeClient(createContext(db));
		const head = await client.readRunSet({ conversationId, limit: 2 });
		const tail = await client.readRunSet({
			conversationId,
			limit: 2,
			offset: 2,
		});
		expect(head.runSet.runs.map(({ id }) => id)).toEqual(["newest", "middle"]);
		expect(tail.runSet.runs.map(({ id }) => id)).toEqual(["oldest"]);
	});

	it("rejects run-set reads without access to the conversation", async () => {
		const db = await createKernelRuntimeDb({
			grantRows: [
				grantRow({ conversationId, userId: "owner-1", access: "owner" }),
			],
		});
		const client = createKernelRuntimeClient(
			createContext(db, { userSub: "other-user" }),
		);
		await expect(client.readRunSet({ conversationId })).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
	});

	it("reports active progress and keeps concurrent delegations and their replies separate", async () => {
		const { db, client, enqueue, read } = await runSetFixture();
		await enqueue("home-echo");
		await enqueue("home-cpo", "tedi-cpo");
		const echo = childLedger(
			db,
			"tedi-echo",
			"tedi-echo:mcp:home-echo_delegate_tedi-echo",
		);
		const cpo = childLedger(
			db,
			"tedi-cpo",
			"tedi-cpo:mcp:home-cpo_delegate_tedi-cpo",
		);

		await echo.push("run.started", "2026-06-06T08:01:00.000Z");
		const active = await read();
		expect([...active.activeRunIds].sort()).toEqual(["home-cpo", "home-echo"]);
		expect(active.runs.find(({ id }) => id === "home-echo")).toMatchObject({
			status: "running",
			progress: { label: "Running" },
		});

		await cpo.finish("Launch checklist: confirm ownership.");
		const finishing = await read();
		expect(finishing.activeRunIds).toEqual(["home-echo"]);
		expect(finishing.runs.find(({ id }) => id === "home-cpo")).toMatchObject({
			status: "completed",
			completedAt,
		});
		await echo.finish("Data check: totals match.");
		expect((await read()).activeRunIds).toEqual([]);
		await read();

		const { messages } = await client.readMessages({
			conversationId,
			limit: 20,
		});
		expect(
			messages
				.filter(isDelegationReply)
				.map(({ id, delegatedTediId, childRunId, content }) => ({
					id,
					delegatedTediId,
					childRunId,
					content,
				})),
		).toEqual(
			expect.arrayContaining([
				{
					id: "home-cpo:async-completion:assistant",
					delegatedTediId: "tedi-cpo",
					childRunId: "tedi-cpo:mcp:home-cpo_delegate_tedi-cpo",
					content: "Launch checklist: confirm ownership.",
				},
				{
					id: "home-echo:async-completion:assistant",
					delegatedTediId: "tedi-echo",
					childRunId: "tedi-echo:mcp:home-echo_delegate_tedi-echo",
					content: "Data check: totals match.",
				},
			]),
		);
		expect(
			(await db.read(kernelRuntimeEvents)).filter(({ messageId }) =>
				isDelegationReply({ id: messageId }),
			),
		).toHaveLength(2);
	});

	it.each([true, false])(
		"records the reply before reconciling a tracked request, with policy enabled=%s",
		async (enabled) => {
			const { db, enqueue, read } = await runSetFixture();
			const runId = "home-tracked";
			await enqueue(runId);
			const row = (await db.read(kernelRuntimeRuns)).find(
				({ id }) => id === runId,
			)!;
			await db.pg
				.update(kernelRuntimeRuns)
				.set({
					metadata: {
						...(row.metadata as Record<string, unknown> | null),
						kernelRequestId: "home:home-tracked",
					},
				})
				.where(eq(kernelRuntimeRuns.id, runId));
			const request = {
				id: "home:home-tracked",
				organizationId: ORG_ID,
				ownerUserId: "user-1",
				sourceKind: "home" as const,
				sourceId: runId,
				conversationId,
				version: 1,
				snapshot: receivedKernelRequest(),
				nextOwner: "kernel",
				nextAction: "file_request",
				nextDueAt: row.createdAt,
				lastEventId: "received",
				createdAt: row.createdAt,
				updatedAt: row.createdAt,
			};
			vi.spyOn(kernelRequestQueries, "getHomeKernelRequest").mockResolvedValue(
				request,
			);
			vi.spyOn(
				kernelRequestPolicy,
				"readKernelRequestPolicy",
			).mockResolvedValue(
				enabled
					? {
							version: 1,
							enabled: true,
							nextOwner: "kernel",
							retryMs: 1000,
							probeTimeoutMs: 1000,
							maxProbeAttempts: 3,
							runBudgetMs: 1000,
							repositoryTargets: [],
						}
					: null,
			);
			const reply = async () =>
				(await db.read(kernelRuntimeEvents)).find(
					({ messageId }) =>
						messageId === "home-tracked:async-completion:assistant",
				);
			const content = "Echo checked the data and found no discrepancies.";
			let replyAtReconciliation: Awaited<ReturnType<typeof reply>>;
			const reconcile = vi
				.spyOn(homeRequestReconciliation, "reconcileHomeKernelRequest")
				.mockImplementation(async () => {
					replyAtReconciliation = await reply();
					return request;
				});
			await childLedger(
				db,
				"tedi-echo",
				"tedi-echo:mcp:home-tracked_delegate_tedi-echo",
			).finish(content);

			await read();

			const message = await reply();
			expect(message?.payload).toMatchObject({ role: "assistant", content });
			const [persisted] = await db.read(kernelRuntimeRuns, {
				where: eq(kernelRuntimeRuns.id, runId),
			});
			expect(persisted?.outputMessageId).toBe(message?.messageId);
			expect(reconcile).toHaveBeenCalledTimes(enabled ? 1 : 0);
			if (enabled) {
				expect(replyAtReconciliation?.payload).toMatchObject({ content });
			}
		},
	);

	it("repairs a missing reply with the child's final answer and skips work on later reads and wakes", async () => {
		const { db, read, wake, replies } = await historicalDelegation();
		const answer = "Full audit result: 3 findings, all fixed.";
		await childLedger(db, "tedi-echo", "echo-repair").finish(answer);

		await wake();

		expect(await replies()).toMatchObject([
			{ payload: { role: "assistant", content: answer } },
		]);

		const inserts = vi.spyOn(db, "insert");
		const updates = vi.spyOn(db, "update");
		let childEvidenceReads = 0;
		const select = db.select.bind(db);
		db.select = (() => {
			const builder = select();
			const from = builder.from.bind(builder);
			builder.from = (table: unknown) => {
				if (isRuntimeEventSource(table)) childEvidenceReads += 1;
				return from(table);
			};
			return builder;
		}) as typeof db.select;
		await read();
		await wake();

		expect(childEvidenceReads).toBe(0);
		expect(inserts).not.toHaveBeenCalled();
		expect(updates).not.toHaveBeenCalled();
	});

	it("keeps the run set readable when a historical delegation Work Item is missing", async () => {
		const { db, row, wake, read } = await historicalDelegation({
			outputMessageId: null,
			metadata: {
				childRunStatus: "completed",
				workItemId: "missing-work-item",
			},
		});

		await wake();
		expect((await read()).runs).toMatchObject([
			{ id: row.id, status: "completed" },
		]);
		const [persisted] = await db.read(kernelRuntimeRuns, {
			where: eq(kernelRuntimeRuns.id, row.id),
		});
		expect(
			(persisted?.metadata as Record<string, unknown> | null)
				?.delegationDisposedChildRunId,
		).toBeUndefined();
	});

	it("retries the end of a canceled run whose Work Item could not be read", async () => {
		const { db, context, row } = await historicalDelegation({
			status: "canceled",
		});
		const wake = () =>
			reconcileInboxWakeRuns(context, {
				organizationId: ORG_ID,
				childRunIds: ["echo-repair"],
				wake: { queuedAtByChildRunId: { "echo-repair": completedAt } },
			});
		const settledChild = async () => {
			const [persisted] = await db.read(kernelRuntimeRuns, {
				where: eq(kernelRuntimeRuns.id, row.id),
			});
			return (persisted?.metadata as Record<string, unknown> | null)
				?.delegationDisposedChildRunId;
		};
		vi.spyOn(
			workItemReads,
			"getWorkItemBySourceIntentId",
		).mockRejectedValueOnce(new Error("db unavailable"));

		expect((await wake()).heldChildRunIds).toEqual(new Set(["echo-repair"]));
		expect(await settledChild()).toBeUndefined();

		expect((await wake()).heldChildRunIds.size).toBe(0);
		expect(await settledChild()).toBe("echo-repair");
	});

	it("repairs a missing reply with the persisted preview when the child cannot be read", async () => {
		const { db, row, wake, replies } = await historicalDelegation();
		db.controls.childRuntimeSelectError = new Error(
			"D1_ERROR: Failed to parse body as JSON, got: Error: Network connection lost.",
		);

		await wake();

		expect(await replies()).toMatchObject([
			{ payload: { content: expect.stringContaining(row.preview!) } },
		]);
	});

	it("keeps the chat open until a Kernel DO wake relays the reply and settles the stream", async () => {
		const { db, context, client, enqueue } = await runSetFixture();
		const runId = "home-wake-relay";
		const childRunId = "tedi-echo:mcp:home-wake-relay_delegate_tedi-echo";
		await enqueue(runId);
		const answer = "Data check: totals match.";
		await childLedger(db, "tedi-echo", childRunId).finish(answer);

		const parentFilter = eq(kernelRuntimeRuns.id, runId);
		// A terminal row alone must not close an open chat before the reply is written.
		await db.pg
			.update(kernelRuntimeRuns)
			.set({ status: "completed" })
			.where(parentFilter);
		expect((await client.readRunEvents({ runId })).stream.closed).toBe(false);
		await db.pg
			.update(kernelRuntimeRuns)
			.set({ status: "queued" })
			.where(parentFilter);

		await reconcileInboxWakeRuns(
			{ ...context, apiKey: undefined, organizationId: undefined },
			{ organizationId: ORG_ID, childRunIds: [childRunId] },
		);

		const page = await client.readRunEvents({ runId });
		expect(page.stream.closed).toBe(true);
		const replyIndex = page.events.findIndex(
			(event) =>
				event.kind === "message.completed" && event.payload?.content === answer,
		);
		expect(replyIndex).toBeGreaterThanOrEqual(0);
		expect(
			page.events.findIndex(({ kind }) => kind === "submission.settled"),
		).toBeGreaterThan(replyIndex);
	});

	it("holds a completion wake until fresh child evidence shows activity or settlement", async () => {
		const { db, context, enqueue } = await runSetFixture();
		const runId = "home-wake-hold";
		const childRunId = "tedi-echo:mcp:home-wake-hold_delegate_tedi-echo";
		await enqueue(runId);
		const child = childLedger(db, "tedi-echo", childRunId);
		const reconcile = () =>
			reconcileInboxWakeRuns(context, {
				organizationId: ORG_ID,
				childRunIds: [childRunId],
				wake: {
					queuedAtByChildRunId: { [childRunId]: "2026-06-06T08:03:00.000Z" },
				},
			});

		await child.push("run.started", "2026-06-06T08:02:00.000Z");
		expect((await reconcile()).heldChildRunIds).toEqual(new Set([childRunId]));
		const parent = (await db.read(kernelRuntimeRuns)).find(
			({ id }) => id === runId,
		)!;
		expect(parent.status).not.toBe("completed");

		await child.push("tool.started", "2026-06-06T08:04:00.000Z");
		expect((await reconcile()).heldChildRunIds.size).toBe(0);

		await child.finish("Data check: totals match.");
		expect((await reconcile()).heldChildRunIds.size).toBe(0);
		const [settledParent] = await db.read(kernelRuntimeRuns, {
			where: eq(kernelRuntimeRuns.id, runId),
		});
		expect(settledParent?.status).toBe("completed");
	});
});
