import { eq } from "drizzle-orm";
import { createRouterClient } from "@orpc/server";
import {
	kernelConversations,
	kernelRuntimeEvents,
	kernelRuntimeRuns,
	kernelConversationGrants,
} from "@tedix/db/schema-pg/tables/kernel";
import { organizations } from "@tedix/db/schema-pg/tables/access";
import { policyPacks } from "@tedix/db/schema-pg/tables/organizations";
import { tediRuntimeEvents, tedis } from "@tedix/db/schema-pg/tables/tedis";
import {
	projects,
	workAttempts,
	workItems,
} from "@tedix/db/schema-pg/tables/work";
import { signInIdentities } from "@tedix/db/test/sign-in-identity";
import "./__tests__/kernel-runtime-work-mocks";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import * as admissions from "@tedix/db/queries/work-items/admission-record";
import { startWorkItemAttempt } from "@tedix/db/queries/work-items/attempts";
import { settleWorkItemAttempt } from "@tedix/db/queries/work-items/attempt-settlement";
import * as attempts from "@tedix/db/queries/work-items/attempt-repository";
import * as childEvidence from "./kernel/child-run-evidence-rows";
import {
	retryDelegationWorkItem,
	resolveDelegationRecoveryBinding,
} from "./kernel-runtime/delegation-retry";
import * as chatDispatchQueries from "@tedix/db/queries/chat-dispatch";
import type { BaseContext } from "../orpc";
import {
	delegationMetadataForPick,
	delegationSessionKeyForDispatch,
} from "./kernel-runtime/delegation-runners";
import { kernelRuntimeTestHooks } from "./kernel-runtime/kernel-test-hooks";
import {
	agentRunEndedHomeMessage,
	enqueueHomeMessage,
} from "../../services/agent-run-ended-notice";
import { startTediRunInChat } from "../../services/workspace-tedi-run";
import { workspaceOutputFixture } from "../../../test/workspace-output-fixture";
import { osWorkspaces } from "@tedix/db/schema-pg/tables/workspaces";
import { buildInternalServiceBindingContext } from "./kernel/internal-service-binding-context";
import { predictAgentRunId } from "./kernel/runtime-shared";
import { acceptProcedure } from "./work-items/work-item-accept";
import { updateSpecificationProcedure } from "./work-items/work-item-update-specification";
import { createProcedure } from "./work-items/work-item-create";
import { getByIdProcedure } from "./work-items/work-item-get";
import {
	ORG_ID,
	createKernelRuntimeDb,
	createContext,
	createKernelRuntimeClient,
	childRuntimeEvent,
	grantRow,
	NATIVE_EXECUTION_REQUIREMENT,
	normalizeKernelRuntimeEventInsert,
	normalizeKernelRuntimeRunInsert,
	normalizeWorkItemInsert,
	runningWorkAttempt,
} from "./__tests__/kernel-runtime-db";

const D1_NETWORK_ERROR =
	"D1_ERROR: Failed to parse body as JSON, got: Error: Network connection lost.";

async function personContext(
	db: Awaited<ReturnType<typeof createKernelRuntimeDb>> | undefined = undefined,
	headers = new Headers(),
) {
	db ??= await createKernelRuntimeDb();
	return {
		...createContext(db, { userSub: "operator-1" }),
		apiKey: undefined,
		authType: "user" as const,
		userRole: "owner",
		headers,
	};
}

function queueDelegations() {
	kernelRuntimeTestHooks.setDelegateRunnerForTest(async (input) => ({
		childConversationId: "agent:main:main",
		childRunId: input.childRunId,
		status: "queued",
	}));
}

function delegate(
	client: ReturnType<typeof createKernelRuntimeClient>,
	idempotencyKey: string,
	content = "Ask the CPO to check the result",
) {
	return client.enqueueMessage({
		conversationId: "home:test",
		content,
		delegateToTediId: "tedi-cpo",
		idempotencyKey,
	});
}

// The picked tedi answers and its child run completes a second later.
function childAnswered(runId: string, content: string) {
	return (["message.completed", "run.completed"] as const).map((kind, index) =>
		childRuntimeEvent({
			createdAt: `2026-06-06T08:01:0${index}.000Z`,
			id: `${runId}:${kind}`,
			kind,
			payload: index ? { status: "completed" } : { role: "assistant", content },
			runId,
			tediId: "tedi-cpo",
		}),
	);
}

describe("kernel runtime router: delegation", () => {
	it("gives an isolated follow-up the prior exchange with this recipient in this Home chat", async () => {
		const db = await createKernelRuntimeDb();
		const previous = {
			organizationId: ORG_ID,
			conversationId: "home:test",
			delegatedTediId: "tedi-cpo",
			kind: "message.received" as const,
		};
		const events = [
			{
				...previous,
				runId: "scope",
				messageId: "scope:input",
				payload: {
					content:
						"Project A, Tuesday UTC; shipped means marked live.\n\nLocal terminal context:\n- cwd: /private/path",
				},
			},
			{
				...previous,
				kind: "message.completed" as const,
				runId: "scope",
				messageId: "scope:async-completion:assistant",
				payload: {
					content: "Verification is waiting on the desktop comparison.",
				},
			},
			{
				...previous,
				conversationId: "home:other",
				runId: "other-chat",
				messageId: "other-chat:input",
				payload: { content: "Other chat marker" },
			},
			{
				...previous,
				delegatedTediId: "tedi-echo",
				runId: "other-tedi",
				messageId: "other-tedi:input",
				payload: { content: "Other recipient marker" },
			},
		];
		await db.seed(
			kernelRuntimeEvents,
			events.map((event, index) =>
				normalizeKernelRuntimeEventInsert({
					...event,
					id: `history-${index}`,
					createdAt: `2025-01-01T00:00:0${index}.000Z`,
				}),
			),
		);
		let history: string | undefined;
		kernelRuntimeTestHooks.setDelegateRunnerForTest(async (input) => {
			history = input.priorContext;
			return { childRunId: input.childRunId, status: "queued" };
		});
		await delegate(
			createKernelRuntimeClient(createContext(db)),
			"follow-up",
			"What shipped?",
		);
		expect(history).toContain(
			"Project A, Tuesday UTC; shipped means marked live.",
		);
		expect(history).toContain("waiting on the desktop comparison");
		expect(history).not.toMatch(
			/Other chat|Other recipient|private\/path|What shipped/,
		);
	});

	it("marks the dispatch as picked by a person only for a signed-in person in Tedix OS", async () => {
		const dispatches: Array<{
			pickedByPerson?: boolean;
			metadata: Record<string, unknown>;
		}> = [];
		kernelRuntimeTestHooks.setDelegateRunnerForTest(async (input) => {
			dispatches.push(input);
			return {
				childConversationId: "agent:main:main",
				childRunId: input.childRunId,
				status: "queued",
			};
		});
		const send = (context: BaseContext, idempotencyKey: string) =>
			createKernelRuntimeClient(context).enqueueMessage({
				conversationId: "home:os:chat-7",
				content: "Ask the CPO to validate the deploy plan",
				delegateToTediId: "tedi-cpo",
				idempotencyKey,
				// A caller cannot claim the pick through request metadata.
				metadata: { pickedByPerson: true },
			});

		await send(await personContext(), "home-pick-person");
		// The same person's credential replayed through the MCP gateway, and an
		// API key, are programmatic callers.
		await send(
			await personContext(
				undefined,
				new Headers({ "X-Tedix-Mcp-Tool-Id": "ask" }),
			),
			"home-pick-mcp",
		);
		await send(
			createContext(await createKernelRuntimeDb()),
			"home-pick-apikey",
		);

		expect(dispatches.map((dispatch) => dispatch.pickedByPerson)).toEqual([
			true,
			false,
			false,
		]);
		for (const dispatch of dispatches)
			expect(dispatch.metadata).not.toHaveProperty("pickedByPerson");
	});

	it("carries the pick to the tedi only from the dispatch's own argument", () => {
		const supplied = {
			pickedByPerson: true,
			turnModel: { modelRef: "azure-openai/unchecked" },
			homeRunId: "home-1",
		};
		const checkedModel = "azure-openai/gpt-6.1-sol";
		expect(delegationMetadataForPick(supplied, false, checkedModel)).toEqual({
			homeRunId: "home-1",
		});
		expect(delegationMetadataForPick(supplied, true)).toEqual({
			homeRunId: "home-1",
			pickedByPerson: true,
		});
		expect(delegationMetadataForPick(supplied, true, checkedModel)).toEqual({
			homeRunId: "home-1",
			pickedByPerson: true,
			turnModel: { modelRef: checkedModel },
		});
	});

	it("keeps one tedi session per chat for a picked tedi and a fresh one otherwise", async () => {
		const key = (
			childRunId: string,
			pickedByPerson: boolean,
			extra: {
				homeConversationId?: string;
				conversationNotice?: boolean;
				restartTask?: boolean;
			} = {},
		) =>
			delegationSessionKeyForDispatch({
				childRunId,
				pickedByPerson,
				homeConversationId: "home:os:chat-7",
				...extra,
			});
		const first = await key("run-1:delegate:tedi-cpo", true);
		expect(await key("run-2:delegate:tedi-cpo", true)).toBe(first);
		const restart = await key("task:retry:1", true, { restartTask: true });
		expect(restart).not.toBe(first);
		expect(restart).toBe(await key("task:retry:1", false));
		expect(
			await key("run-3:delegate:tedi-cpo", true, {
				homeConversationId: "home:os:chat-8",
			}),
		).not.toBe(first);
		// A notice about a run the tedi started there continues the same session.
		expect(
			await key("agent-run-ended-attempt-1:delegate:tedi-cpo", false, {
				conversationNotice: true,
			}),
		).toBe(first);
		// A delegation Home decided itself keeps a session per run.
		expect(await key("run-4:delegate:tedi-cpo", false)).not.toBe(
			await key("run-5:delegate:tedi-cpo", false),
		);
	});

	it("routes a run-ended notice to the picked tedi in the original chat", async () => {
		const db = await createKernelRuntimeDb();
		const context = createContext(db);
		const conversationId = "home:os:chat-7";
		const childRunId =
			"tedi-cpo:mcp:agent-run-ended-attempt-1_delegate_tedi-cpo";
		const dispatch = vi.fn(async () => ({
			childConversationId: "agent:main:main",
			childRunId,
			status: "queued" as const,
		}));
		kernelRuntimeTestHooks.setDelegateRunnerForTest(dispatch);
		const notice = agentRunEndedHomeMessage(
			{
				id: "work-1",
				orgId: ORG_ID,
				title: "Rename the button",
				sourceSessionKey: conversationId,
				stewardType: "tedi",
				stewardId: "tedi-cpo",
			},
			{
				id: "attempt-1",
				executorType: "external_agent",
				outcome: "succeeded",
				summary: null,
			},
		);
		await enqueueHomeMessage(
			buildInternalServiceBindingContext(context, ORG_ID),
			notice!,
		);
		expect(dispatch).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				delegateToTediId: "tedi-cpo",
				pickedByPerson: false,
				content: notice!.content,
				metadata: expect.objectContaining({
					agentRunEnded: true,
					homeConversationId: conversationId,
				}),
			}),
		);
		expect(await db.read(kernelRuntimeEvents)).toContainEqual(
			expect.objectContaining({
				kind: "message.received",
				conversationId,
				payload: expect.objectContaining({
					metadata: expect.objectContaining({ source: "platform" }),
				}),
			}),
		);
	});

	it("settles the delegated isolate dispatch before returning the Home receipt", async () => {
		const context = createContext(await createKernelRuntimeDb());
		const client = createKernelRuntimeClient(context);
		const started = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		kernelRuntimeTestHooks.setDelegateRunnerForTest(async ({ childRunId }) => {
			started.resolve();
			await finish.promise;
			return { childRunId, status: "queued" };
		});

		const pending = delegate(client, "home-dispatch");
		try {
			// Returning before dispatch settles can lose the handoff on isolate eviction.
			await Promise.race([started.promise, pending]);
			expect(
				await Promise.race([
					pending.then(() => "resolved"),
					new Promise((resolve) => setTimeout(() => resolve("pending"), 20)),
				]),
			).toBe("pending");
		} finally {
			finish.resolve();
		}
		expect((await pending).status).toBe("queued");

		await Promise.all(context.waitUntilPromises);
	});

	it.each([
		["tedi", "personal-tedi"],
		["tedi", "personal-tedi", "afterwards"],
		["named-tedi", "named-tedi"],
		["other-member-tedi", null],
	])("accepts Work assigned to %s", async (executorId, targetId, chosen?) => {
		const db = await createKernelRuntimeDb();
		const organizationId = crypto.randomUUID();
		const projectId = crypto.randomUUID();
		const context = { ...(await personContext(db)), organizationId };
		workspaceOutputFixture(db, { uninitialized: true });
		await db.seed(organizations, [
			{ id: organizationId, name: "Personal", slug: "personal" },
		]);
		await db.seed(projects, [
			{
				id: projectId,
				orgId: organizationId,
				key: "PERSONAL",
				name: "Personal",
				createdAt: new Date().toISOString(),
			},
		]);
		await db.pg.execute(
			`INSERT INTO organization_members(id,organization_id,user_id,email,role,status)
			VALUES('work-member','${organizationId}','member-id','member@example.test','owner','active');
			${signInIdentities({ "member-id": "operator-1" })}`,
		);
		await db.seed(tedis, [
			{
				organizationId,
				id: "other-member-tedi",
				name: "Other tedi",
				slug: "other",
				status: "active",
				scope: "personal",
				ownerUserId: "another-person",
				mcpCapabilityProfile: "org_admin",
				createdAt: "2026-01-01T00:00:00.000Z",
			},
			{
				organizationId,
				id: "personal-tedi",
				name: "Personal tedi",
				slug: "personal",
				status: "active",
				scope: "personal",
				ownerUserId: "operator-1",
				mcpCapabilityProfile: "org_admin",
				createdAt: "2026-01-02T00:00:00.000Z",
			},
			{
				organizationId,
				id: "named-tedi",
				name: "Named tedi",
				slug: "named",
				status: "active",
				scope: "organization",
				createdAt: "2026-01-03T00:00:00.000Z",
			},
		]);

		const dispatch = vi.fn(async (input: { childRunId: string }) => ({
			childRunId: input.childRunId,
			status: "queued" as const,
		}));
		kernelRuntimeTestHooks.setDelegateRunnerForTest(dispatch);
		const openStartedRun = vi.fn(
			async (_scope: { workspaceId: string }, input: { chatId: string }) => ({
				conversationId: input.chatId,
			}),
		);
		context.env = {
			...context.env,
			WORKSPACE_RUNTIME: { openStartedRun },
		} as never;
		const client = createRouterClient(
			{
				create: createProcedure,
				accept: acceptProcedure,
				get: getByIdProcedure,
				update: updateSpecificationProcedure,
			},
			{ context },
		);
		const executorReference = { type: "tedi" as const, id: executorId };
		const { id, version } = await client.create({
			projectId,
			title: "Write a launch note",
			description: "Include the delivery date.",
			...(chosen ? {} : { executorReference }),
		});
		const input = {
			id,
			expectedWorkItemVersion: version,
			acceptanceContract: { version: 1, doneLooksLike: "The note is saved." },
		};
		const admissionQueries = await vi.importActual<typeof admissions>(
			"@tedix/db/queries/work-items/admission-record",
		);
		const attemptQueries = await vi.importActual<{
			startWorkItemAttempt: typeof startWorkItemAttempt;
		}>("@tedix/db/queries/work-items/attempts");
		if (targetId) {
			vi.mocked(admissions.prepareWorkAdmission).mockImplementationOnce(
				admissionQueries.prepareWorkAdmission,
			);
			vi.mocked(startWorkItemAttempt).mockImplementationOnce(
				attemptQueries.startWorkItemAttempt,
			);
		}
		const keepAlive = Promise.withResolvers<Promise<unknown>[]>();
		const acceptanceBatchCounts: number[] = [];
		const batch = vi.spyOn(db, "batch");
		const acceptingClient = createRouterClient(acceptProcedure, {
			context: {
				...context,
				waitUntil(promise) {
					context.waitUntil(promise);
					if (acceptanceBatchCounts.length < 2) {
						acceptanceBatchCounts.push(batch.mock.calls.length);
						if (acceptanceBatchCounts.length === 2)
							keepAlive.resolve(context.waitUntilPromises.slice(0, 2));
					}
				},
			},
		});
		const pending = Promise.allSettled([
			acceptingClient(input),
			acceptingClient(input),
		]);
		try {
			// Model losing the response: follow the Worker lifetime promises
			// rather than the two RPC results.
			const protectedWork = await Promise.race([keepAlive.promise, pending]);
			expect(acceptanceBatchCounts).toEqual([0, 0]);
			expect(await Promise.all(protectedWork)).toEqual(
				expect.arrayContaining([
					expect.objectContaining({ id, disposition: "accepted" }),
				]),
			);
			expect(dispatch).toHaveBeenCalledTimes(targetId && !chosen ? 1 : 0);
		} finally {
			await pending;
			batch.mockRestore();
		}
		const results = await pending;
		expect(results.filter(({ status }) => status === "fulfilled")).toHaveLength(
			1,
		);
		await expect(
			client.accept({ id, acceptanceContract: input.acceptanceContract }),
		).rejects.toThrow("Only proposed work can be accepted");
		if (chosen) await client.update({ id, executorReference });
		if (!targetId) {
			expect(dispatch).not.toHaveBeenCalled();
			expect(await client.get({ id })).toMatchObject({
				workItem: { id, disposition: "accepted" },
				tediStart: {
					failure: expect.stringContaining(
						"the assigned tedi is no longer available to you",
					),
				},
			});
			return;
		}
		expect(dispatch).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				delegateToTediId: targetId,
				pickedByPerson: true,
				content: expect.stringContaining("Include the delivery date."),
			}),
		);
		const [attempt] = await db.select().from(workAttempts);
		expect(attempt).toMatchObject({
			workItemId: id,
			executorType: "tedi",
			executorId: targetId,
			runtimeState: "running",
		});
		const [[scope, chat]] = openStartedRun.mock.calls;
		const conversationId = `ws:${scope.workspaceId}:${chat.chatId}`;
		const settlement = await vi.importActual<{
			settleWorkItemAttempt: typeof settleWorkItemAttempt;
		}>("@tedix/db/queries/work-items/attempt-settlement");
		vi.mocked(settleWorkItemAttempt).mockImplementationOnce(
			settlement.settleWorkItemAttempt,
		);
		await db.seed(
			tediRuntimeEvents,
			childAnswered(attempt!.runId!, "The launch is on Friday.").map(
				(event, index) => ({
					...event,
					organizationId,
					tediId: targetId,
					createdAt: new Date(
						Date.parse(attempt!.startedAt!) + index + 1,
					).toISOString(),
				}),
			),
		);
		const kernel = createKernelRuntimeClient(context);
		expect((await kernel.readRun({ runId: chat.chatId })).run.status).toBe(
			"completed",
		);
		expect(await client.get({ id })).toMatchObject({
			workItem: { id, disposition: "completed" },
			tediStart: { conversationId },
		});
	});

	it("keeps a run whose workspace chat did not open, and opens the chat on a repeat without a second run", async () => {
		const workspaceId = "77777777-7777-4777-8777-777777777777";
		const runId = "66666666-6666-4666-8666-666666666666";
		const conversationId = `ws:${workspaceId}:${runId}`;
		const db = await createKernelRuntimeDb();
		const now = "2026-06-06T08:00:00.000Z";
		// A task runs on the tedi's own model, so it starts even while the
		// person's chat default is a model that is gone.
		await db
			.update(organizations)
			.set({ metadata: { chatModels: { defaultRef: "gateway/offline/chat" } } })
			.where(eq(organizations.id, ORG_ID));
		await db.insert(osWorkspaces).values({
			id: workspaceId,
			organizationId: ORG_ID,
			name: "Chats",
			status: "active",
			visibility: "private",
			ownerUserId: "operator-1",
			createdByKind: "user",
			createdById: "operator-1",
			createdAt: now,
			updatedAt: now,
		});
		await db.insert(workItems).values(
			normalizeWorkItemInsert({
				id: "88888888-8888-4888-8888-888888888888",
				orgId: ORG_ID,
				title: "Port the change",
				disposition: "accepted",
				accountableOwnerType: "tedi",
				accountableOwnerId: "tedi-cpo",
				createdAt: now,
				updatedAt: now,
			} as never),
		);
		const dispatched = vi.fn(async (input: { childRunId: string }) => ({
			childRunId: input.childRunId,
			status: "queued" as const,
		}));
		kernelRuntimeTestHooks.setDelegateRunnerForTest(dispatched);
		const openStartedRun = vi
			.fn()
			.mockRejectedValueOnce(new Error("workspace is restarting"))
			.mockResolvedValue({ conversationId: runId });
		const context = await personContext(db);
		context.env = {
			...context.env,
			WORKSPACE_RUNTIME: { openStartedRun },
		} as never;
		const start = () =>
			startTediRunInChat(context, {
				organizationId: ORG_ID,
				workspaceId,
				userId: "operator-1",
				tediId: "tedi-cpo",
				workItemId: "88888888-8888-4888-8888-888888888888",
				title: "Port the change",
				text: "Port the change",
				content: "Port the change",
				idempotencyKey: runId,
			});

		expect(await start()).toMatchObject({ runId, conversationId: null });
		expect(await start()).toMatchObject({ runId, conversationId });
		// A repeat hands over the same child run, which the tedi runs once.
		expect(
			new Set(dispatched.mock.calls.map(([input]) => input.childRunId)).size,
		).toBe(1);
		expect(await db.select().from(workAttempts)).toHaveLength(1);
		expect(
			await db
				.select()
				.from(kernelRuntimeRuns)
				.where(eq(kernelRuntimeRuns.conversationId, conversationId)),
		).toHaveLength(1);
		// The chat lives in the workspace: no Home chat appears beside it.
		expect(await db.select().from(kernelConversations)).toEqual([]);
		await expect(
			createKernelRuntimeClient(context).enqueueMessage({
				conversationId,
				content: "Hello",
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
	});

	it("reports a terminal Home failure in-band when isolate dispatch fails", async () => {
		const context = createContext(await createKernelRuntimeDb());
		const client = createKernelRuntimeClient(context);
		kernelRuntimeTestHooks.setDelegateRunnerForTest(async (input) => ({
			childConversationId: "agent:main:main",
			childRunId: input.childRunId,
			error: "isolate dispatch unavailable",
			status: "failed",
		}));

		const result = await delegate(client, "home-delegate-fail-1");

		expect(result.status).toBe("failed");
		await Promise.all(context.waitUntilPromises);

		const { runSet } = await client.readRunSet({
			conversationId: "home:test",
			limit: 10,
		});
		const failure = {
			reason: "dispatch_failed",
			error: "isolate dispatch unavailable",
			retryable: false,
			childStillRunning: true,
		};
		expect(
			runSet.runs.find((candidate) => candidate.id === result.run.id),
		).toMatchObject({
			status: "failed",
			metadata: { delegationFailure: failure },
		});

		// The failure is not lost from the transcript: it lands on the
		// delegation turn the receipt row renders from.
		const { messages } = await client.readMessages({
			conversationId: "home:test",
			limit: 10,
		});
		expect(
			messages.find(
				(message) => message.role === "assistant" && message.childRunId != null,
			),
		).toMatchObject({ metadata: { metadata: { delegationFailure: failure } } });
	});

	it("blocks a machine caller's email brief by default and queues outbound briefs in auto mode", async () => {
		const db = await createKernelRuntimeDb();
		const context = createContext(db);
		const client = createKernelRuntimeClient(context);
		const brief = "Send an email to the customer about the sample order";
		queueDelegations();
		await expect(
			delegate(client, "home-delegate-reserved-1", brief),
		).rejects.toThrow(/requires a human approval/);
		await db.insert(policyPacks).values({
			id: "auto-mode",
			organizationId: ORG_ID,
			name: "Auto mode",
			slug: "auto-mode",
			status: "active",
			publishedAt: "2026-12-27T00:00:00.000Z",
			definition: {
				governancePolicy: { autonomy: { version: 1, maxRisk: "high" } },
			},
		});
		await expect(
			delegate(client, "home-delegate-reserved-2", brief),
		).resolves.toMatchObject({ status: "queued" });
		await expect(
			delegate(
				client,
				"home-launch-post",
				"Ask CPO to publish the launch post on LinkedIn",
			),
		).resolves.toMatchObject({ status: "queued" });
		await Promise.all(context.waitUntilPromises);
	});

	it.each([
		["events", "completed"],
		["mapping", "empty"],
	] as const)(
		"recovers from a child %s outage with a healthy %s ledger",
		async (outage, recovery) => {
			const db = await createKernelRuntimeDb();
			const context = createContext(db);
			const client = createKernelRuntimeClient(context);
			queueDelegations();
			const result = await delegate(client, "home-outage");
			await Promise.all(context.waitUntilPromises);
			const row = (await db.read(kernelRuntimeRuns)).find(
				(candidate) => candidate.id === result.run.id,
			)!;
			if (outage === "mapping")
				row.runtimeMetadata = {
					...(row.runtimeMetadata as Record<string, unknown> | null),
					dispatch: "workstation-dispatched",
				};
			Object.assign(row, {
				createdAt: "2000-01-01T00:00:00.000Z",
				startedAt: "2000-01-01T00:00:00.000Z",
				updatedAt: "2000-01-01T00:00:00.000Z",
			});
			await db.pg
				.update(kernelRuntimeRuns)
				.set(row)
				.where(eq(kernelRuntimeRuns.id, row.id));
			const before = structuredClone({
				row,
				events: await db.read(kernelRuntimeEvents),
				attempts: await db.read(workAttempts),
			});
			const readError = new Error(D1_NETWORK_ERROR);
			const mapping =
				outage === "mapping"
					? vi
							.spyOn(
								chatDispatchQueries,
								"getChatDispatchMappingByIdempotencyKey",
							)
							.mockRejectedValue(readError)
					: null;
			if (outage === "events") db.controls.childRuntimeSelectError = readError;
			try {
				await client.readRunSet({ conversationId: "home:test", limit: 10 });
				await client.readRun({ runId: row.id });
				expect({
					row: (
						await db.read(kernelRuntimeRuns, {
							where: eq(kernelRuntimeRuns.id, row.id),
						})
					)[0],
					events: await db.read(kernelRuntimeEvents),
					attempts: await db.read(workAttempts),
				}).toEqual(before);
			} finally {
				mapping?.mockRestore();
			}
			db.controls.childRuntimeSelectError = null;
			if (recovery === "completed") {
				await db.seed(tediRuntimeEvents, [
					...childAnswered(
						row.childRunId!,
						"The requested result is verified.",
					),
				]);
			} else {
				// The first healthy read only stamps the quiet sighting.
				const sighting = await client.readRunSet({
					conversationId: "home:test",
					limit: 10,
				});
				expect(
					sighting.runSet.runs.find((run) => run.id === row.id)?.status,
				).toBe("queued");
				const [current] = await db.read(kernelRuntimeRuns, {
					where: eq(kernelRuntimeRuns.id, row.id),
				});
				await db.pg
					.update(kernelRuntimeRuns)
					.set({
						metadata: {
							...(current?.metadata as Record<string, unknown> | null),
							staleDispatchObservedAt: "2000-01-01T00:00:00.000Z",
						},
					})
					.where(eq(kernelRuntimeRuns.id, row.id));
			}
			const recovered = await client.readRunSet({
				conversationId: "home:test",
				limit: 10,
			});
			const recoveredRun = recovered.runSet.runs.find(
				(run) => run.id === row.id,
			);
			if (recovery === "completed") {
				expect(recoveredRun?.status).toBe("completed");
				return;
			}
			// Two quiet looks seal a timeout failure, but the child may still run:
			// no Attempt is written and the Home turn cannot be retried.
			expect(recoveredRun).toMatchObject({
				status: "failed",
				metadata: {
					delegationFailure: {
						reason: "dispatch_failed",
						childStillRunning: true,
					},
				},
			});
			expect(await db.read(workAttempts)).toEqual(before.attempts);
			await expect(client.retryRun({ runId: row.id })).rejects.toThrow(
				/original delegated child may still execute/,
			);
		},
	);

	it("shows only the picked tedi’s answer and keeps its outcome on the run", async () => {
		const db = await createKernelRuntimeDb();
		const client = createKernelRuntimeClient(await personContext(db));
		const conversationId = "home:os:chat-7";
		const childRunId = "tedi-cpo:mcp:home-pick-reply_delegate_tedi-cpo";
		kernelRuntimeTestHooks.setDelegateRunnerForTest(async () => ({
			childConversationId: "agent:main:main",
			childRunId,
			status: "queued",
		}));

		const queued = await client.enqueueMessage({
			conversationId,
			content: "What remains on the deploy plan?",
			delegateToTediId: "tedi-cpo",
			idempotencyKey: "home-pick-reply",
		});

		const answer = "The deploy plan still needs a rollback step.";
		await db.seed(tediRuntimeEvents, [
			...childAnswered(childRunId, `Outcome: needs_follow_up — ${answer}`),
		]);

		const { runSet } = await client.readRunSet({ conversationId, limit: 10 });
		const { messages } = await client.readMessages({
			conversationId,
			limit: 10,
		});
		expect(
			messages
				.filter((message) => message.role === "assistant")
				.map((message) => message.content),
		).toEqual([answer]);
		expect(runSet.runs).toContainEqual(
			expect.objectContaining({
				id: queued.run.id,
				metadata: expect.objectContaining({
					childRunPreview: answer,
					childTaskOutcome: "needs_follow_up",
				}),
			}),
		);
	});

	it("shows a substantive partial delegated result in readRun", async () => {
		const db = await createKernelRuntimeDb();
		const client = createKernelRuntimeClient(createContext(db));
		queueDelegations();
		const { run } = await delegate(client, "home-partial");
		const childRunId = "tedi-cpo:mcp:home-partial_delegate_tedi-cpo";
		await db.seed(
			tediRuntimeEvents,
			childAnswered(
				childRunId,
				"Partial result: identified the missing inputs.",
			),
		);

		expect((await client.readRun({ runId: run.id })).run).toMatchObject({
			status: "partial",
			completedAt: expect.any(String),
			metadata: { childRunStatus: "partial" },
		});
		expect((await client.readRun({ runId: run.id })).run.status).toBe(
			"partial",
		);
	});

	it.each([
		["run.failed then a real completion", "completed", true],
		["a bare run.completed", "failed", false],
	] as const)(
		"settles the parent after %s as %s",
		async (_shape, status, answered) => {
			const db = await createKernelRuntimeDb();
			const client = createKernelRuntimeClient(createContext(db));
			queueDelegations();
			const { run } = await delegate(client, "home-settle-1");
			const childRunId = "tedi-cpo:mcp:home-settle-1_delegate_tedi-cpo";
			const [answer, completion] = childAnswered(
				childRunId,
				"CPO completed the task.",
			);
			if (answered) {
				await db.seed(tediRuntimeEvents, [
					childRuntimeEvent({
						id: "child-failed",
						runId: childRunId,
						tediId: "tedi-cpo",
						kind: "run.failed",
						createdAt: "2026-06-06T08:00:59.000Z",
						payload: { error: "transient orphan sweep" },
					}),
					answer!,
				]);
			}
			await db.seed(tediRuntimeEvents, [completion!]);
			const { runSet } = await client.readRunSet({
				conversationId: "home:test",
				limit: 10,
			});
			expect(
				runSet.runs.find((candidate) => candidate.id === run.id),
			).toMatchObject({ status, metadata: { childRunStatus: status } });
		},
	);
});

describe("kernel runtime router: canonical delegation retry recovery", () => {
	// The shared Work mocks keep no admission rows; recovery re-reads the
	// original admission receipt, so record receipts for this block only.
	const recoveryAdmissionRows = new Map<string, Record<string, unknown>>();
	const recoverySpies: Array<{ mockRestore: () => void }> = [];
	function installRecoveryAdmissions() {
		const prepare = vi
			.mocked(admissions.prepareWorkAdmission)
			.getMockImplementation()!;
		recoverySpies.push(
			vi
				.spyOn(admissions, "prepareWorkAdmission")
				.mockImplementation(async (db, input) => {
					const result = await prepare(db, input);
					const receipt = {
						workItemVersion: input.expectedWorkItemVersion,
						admissionSpecRevision: input.expectedAdmissionSpecRevision,
					};
					recoveryAdmissionRows.set(result.id, receipt);
					return result;
				}),
			vi
				.spyOn(attempts, "getWorkAttemptRepositoryAdmission")
				.mockImplementation(
					async (_db, attempt) =>
						structuredClone(
							recoveryAdmissionRows.get(attempt.admissionId ?? "") ?? null,
						) as never,
				),
		);
	}
	afterEach(() => {
		for (const spy of recoverySpies.splice(0)) spy.mockRestore();
		recoveryAdmissionRows.clear();
	});

	async function reusedWorkRecoveryFixture(
		changeSeed?: (seed: {
			work: ReturnType<typeof normalizeWorkItemInsert>;
			home: ReturnType<typeof normalizeKernelRuntimeRunInsert>;
			attempt: ReturnType<typeof runningWorkAttempt>;
		}) => void,
	) {
		installRecoveryAdmissions();
		const db = await createKernelRuntimeDb();
		const work = Object.assign(
			normalizeWorkItemInsert({
				id: "11111111-1111-4111-8111-111111111111",
				orgId: ORG_ID,
				title: "Existing canonical Work",
				disposition: "accepted",
				version: 2,
				accountableOwnerType: "external_agent",
				accountableOwnerId: "original-owner",
				createdAt: "2026-06-06T08:00:00.000Z",
				metadata: {},
			}),
			{ admissionSpecRevision: "fixture-spec" },
		);
		const home = normalizeKernelRuntimeRunInsert({
			id: "reused-home",
			organizationId: ORG_ID,
			conversationId: "home:reused",
			status: "failed",
			delegatedTediId: "tedi-cpo",
			childRunId: "original-child",
			metadata: {
				workItemId: work.id,
				delegationWorkOrder: {
					kind: "task",
					status: "approved",
					objective: "Recover existing Work",
					executionRequirement: NATIVE_EXECUTION_REQUIREMENT,
				},
			},
		});
		const attempt = Object.assign(
			runningWorkAttempt(work.id, "tedi-cpo", "original-child"),
			{
				admissionId: "original-admission",
				runtimeState: "failed" as const,
				outcome: "failed" as const,
				finishedAt: "2026-06-06T08:01:00.000Z",
				metadata: {
					source: "kernelRuntime.directDelegation",
					canonicalWorkItemReuse: true,
					homeRunId: home.id,
					childRunId: "original-child",
				},
			},
		);
		changeSeed?.({ work, home, attempt });
		attempt.orgId = work.orgId;
		await db.seed(workItems, [work]);
		await db.seed(kernelRuntimeRuns, [home]);
		await db.seed(kernelRuntimeEvents, [
			normalizeKernelRuntimeEventInsert({
				id: "reused-home-input",
				organizationId: ORG_ID,
				conversationId: home.conversationId,
				runId: home.id,
				kind: "message.received",
				payload: { role: "user", content: "Recover existing Work" },
			}),
		]);
		await db.seed(workAttempts, [attempt]);
		recoveryAdmissionRows.set("original-admission", {
			workItemVersion: 2,
			admissionSpecRevision: "fixture-spec",
		});
		await db.seed(tediRuntimeEvents, [
			childRuntimeEvent({
				id: "original-terminal",
				runId: "original-child",
				tediId: "tedi-cpo",
				kind: "run.failed",
				createdAt: "2026-06-06T08:01:00.000Z",
				payload: { status: "failed" },
			}),
		]);
		const context = createContext(db);
		const runner = vi.fn(
			async (input: { childRunId: string; delegateToTediId: string }) => ({
				childRunId: predictAgentRunId({
					clientRequestId: input.childRunId,
					tediId: input.delegateToTediId,
				}),
				status: "queued" as const,
			}),
		);
		kernelRuntimeTestHooks.setDelegateRunnerForTest(runner);
		return {
			db,
			work,
			home,
			attempt,
			context,
			runner,
			retry: (caller: BaseContext = context) =>
				createKernelRuntimeClient(caller).retryDelegation({
					workItemId: work.id,
				}),
			retryCore: (caller: BaseContext) =>
				retryDelegationWorkItem(caller, {
					organizationId: ORG_ID,
					workItemId: work.id,
				}),
		};
	}

	type RecoveryFixture = Awaited<ReturnType<typeof reusedWorkRecoveryFixture>>;
	it("restarts a stopped task under the credit cap of the operator who restarts it", async () => {
		const f = await reusedWorkRecoveryFixture(({ home }) => {
			home.metadata = { ...home.metadata, pickedByPerson: true };
		});
		await f.db.pg
			.update(workAttempts)
			.set({ runtimeState: "cancelled", outcome: "cancelled" })
			.where(eq(workAttempts.id, f.attempt.id));
		await f.db.pg.update(tediRuntimeEvents).set({
			kind: "run.canceled",
			payload: { status: "canceled" },
		});

		const result = await f.retry(await personContext(f.db));
		expect(result.childRunId).not.toBe("original-child");
		expect(result.run.id).toBe(f.home.id);
		expect(f.runner).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				content: "Recover existing Work",
				pickedByPerson: true,
				restartTask: true,
				context: expect.objectContaining({
					authType: "service-binding",
					descopeUserId: "operator-1",
				}),
				metadata: expect.objectContaining({ workItemId: f.work.id }),
			}),
		);
	});

	it.each([true, false])(
		"restarts a lost run only when stopping it records a terminal receipt (%s)",
		async (recordsReceipt) => {
			const f = await reusedWorkRecoveryFixture();
			await f.db.pg
				.update(workAttempts)
				.set({ runtimeState: "expired", outcome: "expired" })
				.where(eq(workAttempts.id, f.attempt.id));
			await f.db.pg.delete(tediRuntimeEvents);
			const stop = vi.fn(async () => {
				if (recordsReceipt)
					await f.db.seed(tediRuntimeEvents, [
						childRuntimeEvent({
							id: "stop-receipt",
							runId: "original-child",
							tediId: "tedi-cpo",
							kind: "run.canceled",
							createdAt: "2026-06-06T08:02:00.000Z",
							payload: { status: "canceled" },
						}),
					]);
				return { attempted: true, outcome: "succeeded" as const };
			});
			kernelRuntimeTestHooks.setChildStopperForTest(stop);

			if (recordsReceipt) {
				await f.retry();
				expect(f.runner).toHaveBeenCalledTimes(1);
			} else {
				await expectRefused(f, /original delegated child may still execute/);
			}
			expect(stop).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({
					organizationId: ORG_ID,
					childRunId: "original-child",
					delegatedTediId: "tedi-cpo",
				}),
			);
		},
	);

	it("starts again with the current task text instead of replaying the earlier request", async () => {
		const f = await reusedWorkRecoveryFixture(({ work, home }) => {
			work.title = "Name one tree and one bird";
			work.description = "Use common names";
			work.acceptanceContract = {
				version: 1,
				doneLooksLike: "Names both animals or plants requested.",
			};
			work.version = 3;
			work.admissionSpecRevision = "edited-spec";
			(
				home.metadata!.delegationWorkOrder as Record<string, unknown>
			).sourceContent = "Name one tree only";
		});
		await f.db.pg
			.update(workAttempts)
			.set({
				runtimeState: "finished",
				outcome: "succeeded",
				metadata: {
					...f.attempt.metadata,
					answerForEarlierTaskText: true,
					retryable: false,
				},
			})
			.where(eq(workAttempts.id, f.attempt.id));
		await f.retry();
		const [dispatch] = f.runner.mock.calls[0]!;
		expect(dispatch).toMatchObject({
			content: expect.stringContaining("Title: Name one tree and one bird"),
			metadata: {
				delegationWorkOrder: {
					sourceContent: expect.stringContaining(
						"Done when: Names both animals or plants requested.",
					),
				},
			},
		});
		expect(dispatch).toMatchObject({
			content: expect.stringContaining("Use common names"),
		});
		expect(dispatch).toMatchObject({
			content: expect.not.stringContaining("Name one tree only"),
		});
	});

	async function expectRefused(
		f: RecoveryFixture,
		error: RegExp | { code: string; message?: RegExp },
		action: () => Promise<unknown> = f.retry,
	) {
		const admitted = vi.mocked(admissions.prepareWorkAdmission).mock.calls
			.length;
		const attemptRows = (await f.db.read(workAttempts)).length;
		const rejection = expect(action()).rejects;
		if (error instanceof RegExp) await rejection.toThrow(error);
		else await rejection.toMatchObject(error);
		expect(admissions.prepareWorkAdmission).toHaveBeenCalledTimes(admitted);
		expect(f.runner).not.toHaveBeenCalled();
		expect(await f.db.read(workAttempts)).toHaveLength(attemptRows);
	}

	it("recovers the complete original request from a runtime-stamped Home run", async () => {
		const f = await reusedWorkRecoveryFixture();
		const origin = structuredClone(f.work);
		const original = `LEAD: ${"Implementation scope and constraints. ".repeat(500)}\nFinal acceptance: preserve the independent oracle.`;
		await f.db.pg
			.update(kernelRuntimeEvents)
			.set({ payload: { role: "user", content: original } })
			.where(eq(kernelRuntimeEvents.id, "reused-home-input"));
		(
			f.home.metadata!.delegationWorkOrder as Record<string, unknown>
		).sourceContent = "LEAD…";
		delete f.home.metadata!.workItemId;
		f.home.runtimeMetadata = { workItemId: f.work.id };
		await f.db.pg
			.update(kernelRuntimeRuns)
			.set(f.home)
			.where(eq(kernelRuntimeRuns.id, f.home.id));

		const result = await f.retry();
		expect(f.runner).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				content: expect.stringContaining(original),
				metadata: expect.objectContaining({
					delegationWorkOrder: expect.objectContaining({
						sourceContent: expect.stringContaining(original),
					}),
				}),
			}),
		);
		expect(result.run).toMatchObject({
			id: f.home.id,
			childRunId: result.childRunId,
			metadata: { workItemId: f.work.id },
		});
		const [home] = await f.db.read(kernelRuntimeRuns, {
			where: eq(kernelRuntimeRuns.id, f.home.id),
		});
		expect(home?.runtimeMetadata).toMatchObject({ workItemId: f.work.id });
		expect(
			await f.db.read(workItems, {
				where: eq(workItems.id, f.work.id),
			}),
		).toMatchObject([origin]);

		// A failed retry must itself remain eligible for canonical recovery.
		const [next] = await f.db.read(workAttempts, {
			where: eq(workAttempts.runId, result.childRunId!),
		});
		expect(next?.runId).toBe(result.childRunId);
		await f.db.pg
			.update(workAttempts)
			.set({
				runtimeState: "failed",
				outcome: "failed",
				finishedAt: next!.startedAt,
			})
			.where(eq(workAttempts.id, next!.id));
		const binding = await resolveDelegationRecoveryBinding(f.context, {
			organizationId: ORG_ID,
			workItemId: f.work.id,
		});
		expect(binding.homeRun.id).toBe(f.home.id);
		expect(binding.attempts.data[0]?.id).toBe(next!.id);
	});

	it("does not admit or dispatch recovery if the original request is unavailable", async () => {
		const f = await reusedWorkRecoveryFixture();
		await f.db.pg.delete(kernelRuntimeEvents);
		(
			f.home.metadata!.delegationWorkOrder as Record<string, unknown>
		).sourceContent = "LEAD…";
		await f.db.pg
			.update(kernelRuntimeRuns)
			.set(f.home)
			.where(eq(kernelRuntimeRuns.id, f.home.id));
		await expectRefused(f, /original request is unavailable/);
	});

	it.each<
		[
			string,
			NonNullable<Parameters<typeof reusedWorkRecoveryFixture>[0]> | null,
			RegExp | { code: string; message: RegExp },
		]
	>([
		[
			"foreign Work",
			({ work }) => {
				work.orgId = "foreign-org";
			},
			/not found/,
		],
		[
			"foreign Home",
			({ home }) => {
				home.organizationId = "foreign-org";
			},
			/Linked Home run .* not found/,
		],
		[
			"untrusted producer",
			({ attempt }) => {
				(attempt.metadata as Record<string, unknown>).source =
					"foreign-controller";
			},
			/canonical failed delegation/,
		],
		[
			"external executor",
			({ attempt }) => {
				attempt.executorType = "external_agent";
				attempt.externalSessionKey = "foreign-session-key";
				attempt.executorSessionId = "foreign-session";
			},
			/canonical failed delegation/,
		],
		[
			"mismatched child",
			({ home }) => {
				home.childRunId = "foreign-child";
			},
			/does not match this Work and Home child/,
		],
		[
			"mismatched tedi",
			({ home }) => {
				home.delegatedTediId = "tedi-echo";
			},
			/does not match this Work and Home child/,
		],
		[
			"missing Work stamp",
			({ home }) => {
				delete home.metadata!.workItemId;
			},
			/does not match this Work and Home child/,
		],
		[
			"conflicting Work stamp",
			({ home }) => {
				home.runtimeMetadata = { workItemId: "foreign-work" };
			},
			/does not match this Work and Home child/,
		],
		[
			"malformed Work stamp",
			({ home, work }) => {
				home.metadata!.workItemId = null;
				home.runtimeMetadata = { workItemId: work.id };
			},
			/does not match this Work and Home child/,
		],
		["missing admission", null, /admission no longer matches/],
		[
			"stale admission",
			({ work }) => {
				work.version++;
			},
			/admission no longer matches/,
		],
		[
			"nonretryable Attempt",
			({ attempt }) => {
				(attempt.metadata as Record<string, unknown>).retryable = false;
			},
			{ code: "CONFLICT", message: /marked not-retryable/ },
		],
		[
			"retry ceiling",
			({ attempt }) => {
				(attempt.metadata as Record<string, unknown>).retryCount = 3;
			},
			{ code: "CONFLICT", message: /Repeated tries did not finish/ },
		],
		[
			"non-accepted Work",
			({ work }) => {
				work.disposition = "proposed";
			},
			{ code: "CONFLICT", message: /only accepted delegations/ },
		],
		[
			"missing terminal receipt",
			null,
			/original delegated child may still execute/,
		],
		[
			"unavailable terminal ledger",
			null,
			/original delegated child may still execute/,
		],
	])(
		"refuses recovery with %s before dispatch",
		async (scenario, change, error) => {
			const f = await reusedWorkRecoveryFixture(change ?? undefined);
			if (scenario === "missing admission")
				recoveryAdmissionRows.delete("original-admission");
			if (scenario === "missing terminal receipt")
				await f.db.pg.delete(tediRuntimeEvents);
			if (scenario === "unavailable terminal ledger")
				f.db.controls.childRuntimeSelectError = new Error(D1_NETWORK_ERROR);
			await expectRefused(f, error);
		},
	);

	it("does not skip a newer live Attempt to recover an older failed one", async () => {
		const f = await reusedWorkRecoveryFixture();
		const newer = runningWorkAttempt(f.work.id, "tedi-cpo", "new-child");
		newer.startedAt = "2026-06-06T08:02:00.000Z";
		newer.attemptNumber = 2;
		await f.db.seed(workAttempts, [newer]);
		await expectRefused(f, /canonical failed delegation/);
	});

	it.each(["route", "core"] as const)(
		"requires actual Home EDIT rather than READ through %s",
		async (surface) => {
			const f = await reusedWorkRecoveryFixture();
			await f.db.seed(kernelConversationGrants, [
				grantRow({
					access: "read",
					conversationId: f.home.conversationId,
					userId: "viewer",
				}),
			]);
			const context = createContext(f.db, { userSub: "viewer" });
			await expectRefused(f, { code: "FORBIDDEN" }, () =>
				surface === "route" ? f.retry(context) : f.retryCore(context),
			);
		},
	);

	it("never falls back from a denied nonnull creation conversation to an editable ledger Home", async () => {
		const f = await reusedWorkRecoveryFixture();
		f.work.sourceSessionKey = "home:creation";
		f.work.metadata = { homeRunId: f.home.id, delegatedTediId: "tedi-cpo" };
		await f.db.pg
			.update(workItems)
			.set(f.work)
			.where(eq(workItems.id, f.work.id));
		await f.db.seed(kernelConversationGrants, [
			grantRow({
				access: "read",
				conversationId: "home:creation",
				userId: "viewer",
			}),
			grantRow({
				access: "edit",
				conversationId: f.home.conversationId,
				userId: "viewer",
			}),
		]);
		const context = createContext(f.db, { userSub: "viewer" });
		await expectRefused(f, { code: "FORBIDDEN" }, () => f.retry(context));
	});

	it("refuses route-to-core conversation drift after authorization", async () => {
		const f = await reusedWorkRecoveryFixture();
		const lookup = vi.mocked(attempts.getWorkAttemptRepositoryAdmission);
		const original = lookup.getMockImplementation()!;
		lookup
			.mockImplementationOnce(original)
			.mockImplementationOnce(async (...args) => {
				const receipt = await original(...args);
				await f.db.pg
					.update(kernelRuntimeRuns)
					.set({ conversationId: "foreign-conversation" })
					.where(eq(kernelRuntimeRuns.id, f.home.id));
				return receipt;
			});
		await expectRefused(f, /changed after authorization/);
	});

	it("rechecks the Home binding after the child terminal read and before admission", async () => {
		const f = await reusedWorkRecoveryFixture();
		const readEvidence = childEvidence.readChildRunEvidenceRows;
		const spy = vi
			.spyOn(childEvidence, "readChildRunEvidenceRows")
			.mockImplementationOnce(async (...args) => {
				const evidence = await readEvidence(...args);
				await f.db.pg
					.update(kernelRuntimeRuns)
					.set({ conversationId: "foreign-conversation" })
					.where(eq(kernelRuntimeRuns.id, f.home.id));
				return evidence;
			});
		try {
			await expectRefused(f, /changed before admission/);
		} finally {
			spy.mockRestore();
		}
	});
});
