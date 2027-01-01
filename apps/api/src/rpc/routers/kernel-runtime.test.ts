import { auditEvents } from "@tedix/db/schema-pg/tables/access";
import {
	kernelConversations,
	kernelRuntimeEvents,
	kernelRuntimeRuns,
	kernelConversationGrants,
} from "@tedix/db/schema-pg/tables/kernel";
import {
	tediApprovalRequests,
	tedis,
	tediRuntimeEvents,
} from "@tedix/db/schema-pg/tables/tedis";
import { workItems } from "@tedix/db/schema-pg/tables/work";
import "./__tests__/kernel-runtime-work-mocks";
import { and, eq } from "drizzle-orm";
import { HomeRunSteering } from "../../kernel/run-steering";
import { LOCAL_DEMO_PROJECT_ID } from "@tedix/auth/local-demo";
import { describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";
import { assembleHomeContext } from "./kernel/context-assembly";
import { insertKernelRuntimeEvent } from "./kernel/kernel-event-writes";
import type { KernelResult } from "./kernel/kernel-types";
import { kernelRuntimeTestHooks } from "./kernel-runtime/kernel-test-hooks";
import {
	ORG_ID,
	WORKSTATION_EXECUTION_REQUIREMENT,
	normalizeKernelRuntimeEventInsert,
	normalizeKernelRuntimeRunInsert,
	createKernelRuntimeDb,
	createContext,
	createKernelRuntimeClient,
	childRuntimeEvent,
	grantRow,
} from "./__tests__/kernel-runtime-db";

function homeAnswer(content: string): KernelResult {
	return {
		assistantContent: content,
		route: {
			routeKind: "answer_in_home",
			rationale: "Answer in Home.",
			risk: "low",
			confidence: 0.9,
			effortClass: "single_read",
			answer: content,
			targetTediId: null,
			targetTediLabel: null,
			toolIntent: null,
			workflowHint: null,
			clarifyingQuestion: null,
			evidenceExpectation: null,
		},
		contextManifest: {
			version: 1,
			budgetTokens: 0,
			sources: [],
			historyCompaction: null,
		},
	};
}

function pauseKernel() {
	const entered = Promise.withResolvers<void>();
	const answer = Promise.withResolvers<KernelResult>();
	kernelRuntimeTestHooks.setKernelForTest(() => {
		entered.resolve();
		return answer.promise;
	});
	return { entered: entered.promise, finish: answer.resolve };
}

function steeringBinding() {
	const values = new Map<string, unknown>();
	const inbox = new HomeRunSteering({
		get: <T>(key: string) => values.get(key) as T | undefined,
		put: (key, value) => values.set(key, value),
		delete: (key) => values.delete(key),
	});
	const control = vi.fn(
		async (input: Parameters<HomeRunSteering["control"]>[0]) =>
			inbox.control(input),
	);
	return {
		control,
		binding: {
			idFromName: (name: string) => name,
			get: () => ({ controlRunSteering: control }),
		},
	};
}

function mockAutoDelegation() {
	const reply = homeAnswer("Delegating to CPO.");
	kernelRuntimeTestHooks.setKernelForTest(async () => ({
		...reply,
		route: {
			...reply.route,
			routeKind: "delegate_tedi",
			effortClass: "embodied",
			targetTediId: "tedi-cpo",
			targetTediLabel: "CPO",
		},
		delegation: {
			workOrder: {
				objective: "Run a bounded workstation proof.",
				executionRequirement: WORKSTATION_EXECUTION_REQUIREMENT,
				outputContract: "Return the proof.",
				toolGuidance: [],
				boundaries: [],
				sourceContent: "Ask CPO to run the workstation proof.",
				targetTediId: "tedi-cpo",
				targetTediLabel: "CPO",
			},
			decision: { canAutoDispatch: true, mode: "auto", reason: "authorized" },
		},
	}));
}

describe("kernel runtime router: core", () => {
	it("pages through Home messages sharing a timestamp without gaps or duplicates", async () => {
		const db = await createKernelRuntimeDb();
		const client = createKernelRuntimeClient(createContext(db));
		const conversationId = "home:tied-messages";
		const createdAt = "2026-07-18T10:00:00.000Z";
		await db.pg.insert(kernelRuntimeEvents).values(
			["message-b", "message-c", "message-a"].map((id) => ({
				id,
				organizationId: ORG_ID,
				conversationId,
				kind: "message.received" as const,
				payload: { content: id },
				createdAt,
			})),
		);

		const input = { conversationId, limit: 2 };
		const first = await client.readMessages(input);
		expect(first.messages.map(({ id }) => id)).toEqual([
			"message-b",
			"message-c",
		]);
		expect(first.nextCursor).toBeTruthy();
		const second = await client.readMessages({
			...input,
			cursor: first.nextCursor ?? undefined,
		});
		expect(second.messages.map(({ id }) => id)).toEqual(["message-a"]);
		expect(second.nextCursor).toBeNull();

		const legacy = await client.readMessages({ ...input, cursor: createdAt });
		expect(legacy.messages).toEqual([]);
	});

	it("maps invalid causal event references to CONFLICT", async () => {
		const db = await createKernelRuntimeDb();
		await expect(
			insertKernelRuntimeEvent(createContext(db), {
				id: "causal-child",
				organizationId: ORG_ID,
				kind: "run.started",
				conversationId: "home:causal",
				causeEventId: "missing-cause",
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
	});

	it("refuses explicit local delegation before creating execution state", async () => {
		const db = await createKernelRuntimeDb();
		const client = createKernelRuntimeClient(
			createContext(db, {
				env: {
					TEDIX_LOCAL_DEMO_ENABLED: "true",
					DESCOPE_PROJECT_ID: LOCAL_DEMO_PROJECT_ID,
				},
			}),
		);
		const delegateRunner = vi.fn();
		kernelRuntimeTestHooks.setDelegateRunnerForTest(delegateRunner);
		await expect(
			client.enqueueMessage({
				content: "Review the supplier proposal",
				delegateToTediId: "tedi-cpo",
				idempotencyKey: "local-delegation",
			}),
		).rejects.toThrow("Tedis run only in Tedix Cloud");
		expect(delegateRunner).not.toHaveBeenCalled();
		expect(await db.read(tediApprovalRequests)).toHaveLength(0);
		expect(await db.read(workItems)).toHaveLength(0);
		expect(await db.read(kernelRuntimeRuns)).toHaveLength(0);
		expect(await db.read(kernelRuntimeEvents)).toHaveLength(0);
	});

	/** A tedi whose cloud computer opens the Tedix repository. */
	async function createTedixRepositoryDb() {
		const db = await createKernelRuntimeDb();
		await db
			.update(tedis)
			.set({ repoConfig: { repoUrl: "https://github.com/tedix-hq/tedix.git" } })
			.where(eq(tedis.id, "tedi-cpo"));
		return db;
	}

	it("refuses a declared cloud push before Work or child delivery", async () => {
		const db = await createTedixRepositoryDb();
		const client = createKernelRuntimeClient(
			createContext(db, { userSub: "operator-1" }),
		);
		const delegateRunner = vi.fn();
		kernelRuntimeTestHooks.setDelegateRunnerForTest(delegateRunner);
		await expect(
			client.enqueueMessage({
				content: "Fix the login bug.",
				delegateToTediId: "tedi-cpo",
				idempotencyKey: "declared-cloud-push",
				metadata: { repositoryPublication: "git_push" },
			}),
		).rejects.toThrow(/verified runner.*work handoff/);
		expect(delegateRunner).not.toHaveBeenCalled();
		expect(await db.read(workItems)).toHaveLength(0);
		expect(await db.read(tediApprovalRequests)).toHaveLength(0);
	});

	it.each([
		"Change no files. In two sentences, explain what git push does in tedix-hq/tedix.",
		"Send a push to my phone when the tests finish.",
		"Write the release note and publish it.",
		"Fix the bug in tedix-hq/tedix, then git push to main.",
	])("delivers a person's message as written: %s", async (content) => {
		const db = await createTedixRepositoryDb();
		await db.seedPersonChats("operator-1");
		const client = createKernelRuntimeClient({
			...createContext(db, { userSub: "operator-1" }),
			apiKey: undefined,
			authType: "user",
			userRole: "owner",
		});
		const delegateRunner = vi.fn(async (input: { childRunId: string }) => ({
			childConversationId: "agent:main:main",
			childRunId: input.childRunId,
			status: "queued" as const,
		}));
		kernelRuntimeTestHooks.setDelegateRunnerForTest(delegateRunner);
		await client.enqueueMessage({
			content,
			delegateToTediId: "tedi-cpo",
			idempotencyKey: "undeclared-cloud-push",
		});
		expect(delegateRunner).toHaveBeenCalledOnce();
		expect(delegateRunner).toHaveBeenCalledWith(
			expect.objectContaining({ content: expect.stringContaining(content) }),
		);
	});

	it("reads a delegated child's events and run tree through the authorized parent", async () => {
		const db = await createKernelRuntimeDb();
		const childRunId = "tedi-cto:mcp:home-child-stream-1_approved_tedi-cto";
		await db.seed(kernelRuntimeRuns, [
			normalizeKernelRuntimeRunInsert({
				id: "home-child-stream-1",
				organizationId: ORG_ID,
				conversationId: "home:child-stream",
				status: "running",
				delegatedTediId: "tedi-cto",
				childRunId,
				metadata: { delegatedTediSlug: "cto", childRunStatus: "running" },
			}),
		]);
		await db.seed(tediRuntimeEvents, [
			childRuntimeEvent({
				createdAt: "2026-07-18T10:00:00.000Z",
				id: "child-tool",
				kind: "tool.completed",
				payload: { name: "work.list_work_items" },
				runId: childRunId,
				tediId: "tedi-cto",
				toolCallId: "tool-call-1",
			}),
		]);

		const client = createKernelRuntimeClient(createContext(db));
		const tree = await client.readChildRunTree({
			conversationId: "home:child-stream",
		});
		expect(tree.tree).toMatchObject({
			conversationId: "home:child-stream",
			activeNodeId: `child:tedi-cto:${childRunId}`,
			nodes: [
				{
					id: `child:tedi-cto:${childRunId}`,
					homeRunId: "home-child-stream-1",
					delegatedTediId: "tedi-cto",
					childRunId,
					label: "cto",
					status: "running",
					active: true,
					children: [],
				},
			],
		});

		await db.seed(tediRuntimeEvents, [
			childRuntimeEvent({
				approvalRequestId: "approval-1",
				createdAt: "2026-07-18T10:00:01.000Z",
				id: "child-approval",
				kind: "approval.requested",
				payload: { description: "Approve the write" },
				runId: childRunId,
				tediId: "tedi-cto",
			}),
			childRuntimeEvent({
				createdAt: "2026-07-18T10:00:02.000Z",
				id: "child-terminal",
				kind: "run.completed",
				messageId: "message-1",
				runId: childRunId,
				tediId: "tedi-cto",
			}),
		]);

		const result = await client.readRunEvents({
			runId: "home-child-stream-1",
			childRunId,
			delegatedTediId: "tedi-cto",
			offset: 0,
		});

		expect(result.events.map((event) => event.id)).toEqual([
			"child-tool",
			"child-approval",
			"child-terminal",
		]);
		expect(result.events[0]).toMatchObject({ toolCallId: "tool-call-1" });
		expect(result.events[1]).toMatchObject({
			approvalRequestId: "approval-1",
		});
		expect(result.events[2]).toMatchObject({ messageId: "message-1" });
		expect(result.stream).toMatchObject({
			streamId: `home:home-child-stream-1:child:${childRunId}`,
			offset: 0,
			nextOffset: 3,
			closed: true,
			terminalEventId: "child-terminal",
		});

		const byChildId = await client.readRunEvents({ runId: childRunId });
		expect(byChildId.events.map((event) => event.id)).toEqual(
			result.events.map((event) => event.id),
		);
		expect(byChildId.stream.streamId).toBe(result.stream.streamId);
	});

	it("fails a Home run whose delegated child went silent past its deadline", async () => {
		const db = await createKernelRuntimeDb();
		const childRunId = "tedi-cfo:mcp:home-child-stall-1_approved_tedi-cfo";
		await db.seed(tedis, [
			{
				id: "tedi-cfo",
				name: "CFO",
				slug: "cfo",
				organizationId: ORG_ID,
				runtimeKind: "agent",
			},
		]);
		await db.seed(kernelRuntimeRuns, [
			normalizeKernelRuntimeRunInsert({
				id: "home-child-stall-1",
				organizationId: ORG_ID,
				conversationId: "home:child-stall",
				status: "running",
				delegatedTediId: "tedi-cfo",
				childRunId,
				startedAt: "2026-01-05T14:50:52.000Z",
				createdAt: "2026-01-05T14:50:47.000Z",
				updatedAt: "2026-01-05T14:57:09.000Z",
				metadata: {
					delegationWorkOrder: {
						budget: { maxToolCalls: 12, deadlineMs: 600_000 },
					},
				},
			}),
		]);
		await db.seed(tediRuntimeEvents, [
			childRuntimeEvent({
				createdAt: "2026-01-05T14:50:52.000Z",
				id: "child-stall-started",
				kind: "run.started",
				runId: childRunId,
				tediId: "tedi-cfo",
			}),
			childRuntimeEvent({
				createdAt: "2026-01-05T14:57:09.000Z",
				id: "child-stall-context",
				kind: "context.injected",
				runId: childRunId,
				tediId: "tedi-cfo",
			}),
		]);

		const client = createKernelRuntimeClient(createContext(db));
		const { run } = await client.readRun({ runId: "home-child-stall-1" });

		expect(run.status).toBe("failed");
		expect(run.metadata?.childRunPreview).toContain(
			"The tedi stopped responding and did not finish within its 10-minute limit.",
		);
	});

	it("attempts settlement repair for an admitted terminal parent with no receipt", async () => {
		const db = await createKernelRuntimeDb();
		await db.seed(kernelRuntimeRuns, [
			normalizeKernelRuntimeRunInsert({
				id: "home-missed-settlement",
				organizationId: ORG_ID,
				conversationId: "home:missed-settlement",
				status: "completed",
				completedAt: "2026-07-19T20:41:24.082Z",
			}),
		]);
		await db.seed(kernelRuntimeEvents, [
			normalizeKernelRuntimeEventInsert({
				id: "home-admitted",
				organizationId: ORG_ID,
				kind: "submission.admitted",
				conversationId: "home:missed-settlement",
				runId: "home-missed-settlement",
				payload: { submissionId: "sub:home-missed-settlement" },
				createdAt: "2026-07-19T20:40:00.000Z",
			}),
			normalizeKernelRuntimeEventInsert({
				id: "home-completed",
				organizationId: ORG_ID,
				kind: "run.completed",
				conversationId: "home:missed-settlement",
				runId: "home-missed-settlement",
				createdAt: "2026-07-19T20:41:24.082Z",
			}),
		]);
		await db.admitSubmissions("home-missed-settlement");
		const client = createKernelRuntimeClient(createContext(db));

		await client.readRunEvents({
			runId: "home-missed-settlement",
			offset: 0,
		});

		expect(await db.submissionSettleCalls()).toContainEqual({
			submissionId: "sub:home-missed-settlement",
			outcome: "settled",
		});
	});

	it("rejects child selectors that are not referenced by the authorized parent", async () => {
		const db = await createKernelRuntimeDb();
		await db.seed(kernelRuntimeRuns, [
			normalizeKernelRuntimeRunInsert({
				id: "home-child-stream-auth",
				organizationId: ORG_ID,
				conversationId: "home:child-stream-auth",
				status: "running",
				delegatedTediId: "tedi-cto",
				childRunId: "allowed-child",
			}),
		]);
		const client = createKernelRuntimeClient(createContext(db));

		await expect(
			client.readRunEvents({
				runId: "home-child-stream-auth",
				childRunId: "other-child",
				delegatedTediId: "tedi-cto",
			}),
		).rejects.toThrow(/Delegated child run not found/);
		await expect(
			client.readRunEvents({
				runId: "home-child-stream-auth",
				childRunId: "allowed-child",
				delegatedTediId: "tedi-cpo",
			}),
		).rejects.toThrow(/Delegated child run not found/);
	});

	it("requires an edit grant for Home turn posting only after a conversation opts in", async () => {
		const db = await createKernelRuntimeDb();
		const reader = createKernelRuntimeClient(
			createContext(db, { userSub: "operator-1" }),
		);
		const turn = { conversationId: "home:locked", content: "Post to Home" };
		await reader.enqueueMessage({ ...turn, idempotencyKey: "before-grant" });

		await db.seed(kernelConversationGrants, [
			grantRow({
				access: "read",
				conversationId: turn.conversationId,
				userId: "operator-1",
			}),
		]);
		const restrictedTurn = { ...turn, idempotencyKey: "after-grant" };
		await expect(reader.enqueueMessage(restrictedTurn)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});

		await db.pg.update(kernelConversationGrants).set({ access: "edit" });
		await reader.enqueueMessage(restrictedTurn);
	});

	it("requires conversation write access for steering inspection and withdrawal", async () => {
		const db = await createKernelRuntimeDb({
			grantRows: [
				grantRow({
					access: "read",
					conversationId: "home:steering-access",
					userId: "operator-1",
				}),
			],
		});
		await db.seed(kernelRuntimeRuns, [
			normalizeKernelRuntimeRunInsert({
				id: "steering-access",
				organizationId: ORG_ID,
				conversationId: "home:steering-access",
				status: "running",
			}),
		]);
		const { binding, control } = steeringBinding();
		const context = createContext(db, {
			userSub: "operator-1",
			env: { KERNEL: binding },
		});
		const client = createKernelRuntimeClient(context);
		const runId = "steering-access";
		const steer = {
			runId,
			instruction: "Change direction",
			idempotencyKey: "steer-access",
		};
		await expect(client.steerRun(steer)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		for (const action of ["inspect", "withdraw"] as const)
			await expect(
				client.controlRunSteering({ runId, action }),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(control).not.toHaveBeenCalled();
		await db.pg.update(kernelConversationGrants).set({ access: "edit" });
		await client.steerRun(steer);
		const queued = await client.controlRunSteering({
			runId,
			action: "inspect",
		});
		expect(queued.messages).toMatchObject([
			{ content: steer.instruction, status: "queued" },
		]);

		await db.pg.update(kernelRuntimeRuns).set({ status: "completed" });
		await client.steerRun(steer);
		await expect(
			client.steerRun({ ...steer, instruction: "Different content" }),
		).rejects.toThrow(/different content/);
		const withdrawn = await client.controlRunSteering({
			runId,
			action: "withdraw",
		});
		expect(withdrawn.messages).toEqual([
			{ ...queued.messages[0], status: "withdrawn" },
		]);
	});

	it("returns a server error when steering a Home run without a kernel binding", async () => {
		const db = await createKernelRuntimeDb();
		const runId = "steering-no-kernel";
		await db.seed(kernelRuntimeRuns, [
			normalizeKernelRuntimeRunInsert({
				id: runId,
				organizationId: ORG_ID,
				conversationId: "home:steering-no-kernel",
				status: "running",
			}),
		]);
		const client = createKernelRuntimeClient(createContext(db));
		await expect(
			client.steerRun({ runId, instruction: "Change direction" }),
		).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR" });
	});

	it("returns CONFLICT when the delegated conversation is not ready for steering", async () => {
		const db = await createKernelRuntimeDb();
		const runId = "steering-child-not-ready";
		await db.seed(kernelRuntimeRuns, [
			normalizeKernelRuntimeRunInsert({
				id: runId,
				organizationId: ORG_ID,
				conversationId: "home:steering-child-not-ready",
				status: "running",
				delegatedTediId: "tedi-cto",
				childRunId: "steering-child",
				childConversationId: null,
			}),
		]);
		const client = createKernelRuntimeClient(createContext(db));
		await expect(
			client.controlRunSteering({ runId, action: "inspect" }),
		).rejects.toMatchObject({ code: "CONFLICT" });
	});

	it("returns CONFLICT when cancelling or steering a terminal Home run", async () => {
		const runId = "home-terminal";
		const db = await createKernelRuntimeDb();
		await db.seed(kernelRuntimeRuns, [
			normalizeKernelRuntimeRunInsert({
				id: runId,
				organizationId: ORG_ID,
				conversationId: "home:terminal",
				status: "completed",
			}),
		]);
		const client = createKernelRuntimeClient(createContext(db));
		const expectedError = {
			code: "CONFLICT",
			message: "That reply has already ended. Send a new message to continue.",
		};

		await Promise.all([
			expect(client.cancelRun({ runId })).rejects.toMatchObject(expectedError),
			expect(
				client.steerRun({ runId, instruction: "Change direction" }),
			).rejects.toMatchObject(expectedError),
		]);
	});

	it("auto-dispatches an authorized Kernel delegate_tedi route and links the child run", async () => {
		const db = await createKernelRuntimeDb();
		const context = createContext(db, {
			userSub: "operator-1",
		});
		const client = createKernelRuntimeClient(context);
		const delegateRunner = vi.fn(async (input: { childRunId: string }) => ({
			childConversationId: "agent:main:main",
			childRunId: input.childRunId,
			status: "queued" as const,
		}));
		kernelRuntimeTestHooks.setDelegateRunnerForTest(delegateRunner);
		mockAutoDelegation();

		await client.enqueueMessage({
			conversationId: "home:test",
			content: "Ask CPO to run the workstation proof.",
			idempotencyKey: "home-auto-deleg-1",
		});

		expect(delegateRunner).toHaveBeenCalledOnce();
		const [dispatch] = delegateRunner.mock.calls[0]!;
		expect(dispatch).toMatchObject({
			childRunId: expect.any(String),
			delegateToTediId: "tedi-cpo",
			metadata: {
				homeRunId: "home-auto-deleg-1",
				homeConversationId: "home:test",
				delegationWorkOrder: {
					objective: "Run a bounded workstation proof.",
				},
			},
		});
		expect((await db.read(kernelRuntimeRuns))[0]).toMatchObject({
			id: "home-auto-deleg-1",
			status: "queued",
			delegatedTediId: "tedi-cpo",
			childRunId: dispatch.childRunId,
			completedAt: null,
		});
		const terminalEvents = await db.read(kernelRuntimeEvents, {
			where: and(
				eq(kernelRuntimeEvents.organizationId, ORG_ID),
				eq(kernelRuntimeEvents.runId, "home-auto-deleg-1"),
				eq(kernelRuntimeEvents.kind, "run.completed"),
			),
		});
		expect(terminalEvents).toMatchObject([
			{ childRunId: dispatch.childRunId, payload: { status: "queued" } },
		]);
	});

	it("observe-only suppresses delegate dispatch and rejects explicit effects before they start", async () => {
		const db = await createKernelRuntimeDb();
		const client = createKernelRuntimeClient(
			createContext(db, { userSub: "operator-1" }),
		);
		const delegateRunner = vi.fn();
		kernelRuntimeTestHooks.setDelegateRunnerForTest(delegateRunner);
		mockAutoDelegation();

		const result = await client.enqueueMessage({
			conversationId: "home:observe",
			content: "Who should run this?",
			idempotencyKey: "observe-delegate-1",
			executionPolicy: "observe_only",
		});

		expect(delegateRunner).not.toHaveBeenCalled();
		expect(result.run.metadata).toMatchObject({
			executionPolicy: "observe_only",
			effectsSuppressed: true,
			kernelRoute: null,
			kernelObservation: {
				selectedRoute: { routeKind: "delegate_tedi" },
				outcome: "effects_suppressed",
			},
			homeDelegation: null,
		});
		expect(result.run.childRunId).toBeNull();
		expect(
			(await db.read(kernelRuntimeEvents)).find(
				(event) => event.kind === "run.completed",
			)?.payload,
		).toMatchObject({ status: "completed" });

		await expect(
			client.enqueueMessage({
				conversationId: "home:observe-explicit",
				content: "Delegate this",
				idempotencyKey: "observe-explicit-1",
				delegateToTediId: "tedi-cpo",
				executionPolicy: "observe_only",
			}),
		).rejects.toThrow(/cannot explicitly delegate/);
		expect(await db.read(workItems)).toHaveLength(0);
		expect(await db.read(tediApprovalRequests)).toHaveLength(0);
		await expect(
			client.enqueueMessage({
				conversationId: "home:observe-attachment",
				content: "Inspect this",
				idempotencyKey: "observe-attachment-1",
				executionPolicy: "observe_only",
				attachments: [
					{
						content: "SGVsbG8=",
						fileName: "evidence.txt",
						mimeType: "text/plain",
						type: "file",
					},
				],
			}),
		).rejects.toThrow(/cannot include attachments/);
	});

	it("threads conversation history across kernel turns and isolates conversations", async () => {
		const db = await createKernelRuntimeDb();
		const client = createKernelRuntimeClient(createContext(db));
		// The stub runs the real context assembly against the fake D1 ledger
		// with exactly the args the turn body threads through — pinning the
		// persist-first transcript → history seam end to end.
		const histories: string[][] = [];
		kernelRuntimeTestHooks.setKernelForTest(async (args) => {
			const ctx = await assembleHomeContext(args.db, args.organizationId, {
				conversationId: args.conversationId,
				excludeMessageId: args.currentUserMessageId,
			});
			histories.push(ctx.history.map(({ content }) => content));
			return homeAnswer("Noted.");
		});

		await client.enqueueMessage({
			conversationId: "home:memory-a",
			content: "remember my codename is BLUEFALCON-7919",
			idempotencyKey: "memory-a-1",
		});
		await client.enqueueMessage({
			conversationId: "home:memory-a",
			content: "what's my codename?",
			idempotencyKey: "memory-a-2",
		});
		await client.enqueueMessage({
			conversationId: "home:memory-b",
			content: "unrelated turn in another conversation",
			idempotencyKey: "memory-b-1",
		});

		expect(histories).toEqual([
			[],
			["remember my codename is BLUEFALCON-7919", "Noted."],
			[],
		]);
	});

	it("persists the turn before the kernel resolves and registers completion with waitUntil", async () => {
		const db = await createKernelRuntimeDb();
		const context = createContext(db) as BaseContext & {
			waitUntilPromises: Promise<unknown>[];
		};
		const client = createKernelRuntimeClient(context);
		const kernel = pauseKernel();

		const pending = client.enqueueMessage({
			conversationId: "home:durable",
			content: "check my gmail inbox",
			idempotencyKey: "home-durable-1",
		});
		await kernel.entered;

		const mid = await client.readRun({ runId: "home-durable-1" });
		expect(mid.run.status).toBe("running");
		expect(mid.run.metadata).toMatchObject({ kernelRoute: null });
		// The kernel work is registered with waitUntil: a disconnected caller
		// no longer cancels the route decision or loses the turn.
		expect(context.waitUntilPromises.length).toBeGreaterThan(0);

		kernel.finish(homeAnswer("The inbox is clear."));
		await pending;

		const read = await client.readRun({ runId: "home-durable-1" });
		expect(read.run).toMatchObject({
			status: "completed",
			metadata: { kernelRoute: { routeKind: "answer_in_home" } },
		});
	});

	it("a cancel that lands mid-kernel wins over the completion patch (running → completed guard)", async () => {
		const db = await createKernelRuntimeDb();
		const context = createContext(db);
		const client = createKernelRuntimeClient(context);
		const kernel = pauseKernel();

		const pending = client.enqueueMessage({
			conversationId: "home:cancel-race",
			content: "slow kernel turn",
			idempotencyKey: "home-cancel-race-1",
		});
		await kernel.entered;

		await client.cancelRun({
			runId: "home-cancel-race-1",
			reason: "operator changed their mind",
		});
		kernel.finish(homeAnswer("Arrived too late."));
		await pending;

		const read = await client.readRun({ runId: "home-cancel-race-1" });
		expect(read.run.status).toBe("canceled");
		expect(read.run.metadata).toMatchObject({ kernelRoute: null });
		expect(await db.read(auditEvents)).toContainEqual(
			expect.objectContaining({
				actorId: "api-key-1",
				actorType: "api_key",
				action: "kernel.run.canceled",
				resourceType: "kernel_run",
				resourceId: "home-cancel-race-1",
				metadata: expect.objectContaining({
					source: "kernelRuntime.cancelRun",
					conversationId: "home:cancel-race",
					reason: "operator changed their mind",
				}),
			}),
		);
	});

	it("steers an active Home run and preserves the steering through kernel completion", async () => {
		const db = await createKernelRuntimeDb();
		const context = createContext(db);
		const client = createKernelRuntimeClient(context);
		const kernel = pauseKernel();

		const pending = client.enqueueMessage({
			conversationId: "home:steer-race",
			content: "slow kernel turn",
			idempotencyKey: "home-steer-race-1",
		});
		await kernel.entered;

		Object.assign(context.env, { KERNEL: steeringBinding().binding });
		const instruction = "Focus on Acme evidence first.";
		const steered = await client.steerRun({
			runId: "home-steer-race-1",
			instruction,
		});
		expect(steered.run.status).toBe("running");
		expect(await db.read(kernelRuntimeEvents)).toContainEqual(
			expect.objectContaining({
				kind: "message.received",
				runId: "home-steer-race-1",
				payload: expect.objectContaining({ content: instruction }),
			}),
		);

		kernel.finish(homeAnswer("Reviewed the evidence."));
		await pending;

		const read = await client.readRun({ runId: "home-steer-race-1" });
		expect(read.run.status).toBe("completed");
		expect(read.run.metadata).toMatchObject({
			latestSteeringInstruction: instruction,
			kernelRoute: { routeKind: "answer_in_home" },
			steeringInstructions: [expect.objectContaining({ instruction })],
		});
		expect(await db.read(auditEvents)).toContainEqual(
			expect.objectContaining({
				actorId: "api-key-1",
				actorType: "api_key",
				action: "kernel.run.steered",
				resourceType: "kernel_run",
				resourceId: "home-steer-race-1",
				metadata: expect.objectContaining({
					source: "kernelRuntime.steerRun",
					conversationId: "home:steer-race",
					instructionLength: instruction.length,
					instructionPreview: instruction,
				}),
			}),
		);
	});

	it("queues a route failure for automatic redrive, and preserves manual retry access checks after exhaustion", async () => {
		const db = await createKernelRuntimeDb();
		await db.seed(kernelConversations, [
			{
				id: `${ORG_ID}:home:test`,
				organizationId: ORG_ID,
				conversationId: "home:test",
				lastMessageAt: "2026-06-06T08:00:00.000Z",
			},
		]);
		const context = {
			...createContext(db, { userSub: "member-1" }),
			authType: "user" as const,
			apiKey: undefined,
			userRole: "member" as const,
		};
		const scheduled: unknown[] = [];
		context.env.KERNEL = {
			idFromName: (id: string) => id,
			get: () => ({
				scheduleRouteRedrive: async (input: unknown) => {
					scheduled.push(input);
				},
			}),
		} as unknown as CloudflareEnv["KERNEL"];
		const client = createKernelRuntimeClient(context);
		const kernel = vi.fn(async (_input: unknown) => null);
		kernelRuntimeTestHooks.setKernelForTest(kernel);

		const result = await client.enqueueMessage({
			conversationId: "home:test",
			content: "Capture this idea for the quarterly planning review",
			idempotencyKey: "kernel-null-1",
		});
		// The durable retry is queued before reporting it to the caller.
		expect(result.run.status).toBe("queued");
		expect(scheduled).toHaveLength(1);
		expect(result.run.metadata).toMatchObject({
			kernelRoute: null,
			routeFailure: {
				code: "HOME_ROUTE_UNAVAILABLE",
				retryable: true,
				retryRunId: result.run.id,
			},
		});
		const { transitionKernelRuntimeRunStatus } =
			await import("@tedix/db/queries/kernel-run-updates");
		await transitionKernelRuntimeRunStatus(context.db, {
			id: result.run.id,
			organizationId: result.run.organizationId,
			fromStatus: "queued",
			patch: { status: "running" },
		});
		const { runKernelTurnWork } = await import("./kernel/turn-work");
		const { buildKernelTurnWorkDeps } =
			await import("./kernel-runtime/turn-delegation");
		const saved =
			scheduled[0] as import("./kernel/turn-work-contracts").KernelTurnWorkInput;
		const exhausted = await runKernelTurnWork(
			buildKernelTurnWorkDeps(context),
			{
				...saved,
				assistantMessageId: `${saved.assistantMessageId}:route-redrive`,
				runRowMetadata: { ...saved.runRowMetadata, routeRetryCount: 1 },
			},
		);
		expect(exhausted.run.status).toBe("failed");
		expect(
			(await client.readRun({ runId: result.run.id })).run.outputMessageId,
		).toBe(exhausted.assistantMessage.id);
		expect(scheduled).toHaveLength(1);
		const otherMember = createKernelRuntimeClient({
			...context,
			user: { sub: "member-2" } as BaseContext["user"],
		});
		await expect(
			otherMember.retryRun({ runId: result.run.id }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await db.seed(kernelConversationGrants, [
			grantRow({
				conversationId: "home:test",
				userId: "member-1",
				access: "read",
			}),
		]);
		await expect(
			client.retryRun({ runId: result.run.id }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await db.pg.update(kernelConversationGrants).set({ access: "edit" });
		const [retried, duplicate] = await Promise.all([
			client.retryRun({ runId: result.run.id }),
			client.retryRun({ runId: result.run.id }),
		]);
		const repeated = await client.retryRun({ runId: result.run.id });
		expect(repeated.newRunId).toBe(retried.newRunId);
		expect(retried.newRunId).not.toBe(result.run.id);
		expect(duplicate.newRunId).toBe(retried.newRunId);
		expect(kernel).toHaveBeenCalledTimes(3);
		expect(kernel.mock.calls[1]?.[0]).toMatchObject({
			content: "Capture this idea for the quarterly planning review",
			conversationId: "home:test",
		});
	});

	it("persists an organization-owned Home answer when no idempotency key is supplied", async () => {
		const db = await createKernelRuntimeDb();
		const client = createKernelRuntimeClient(createContext(db));
		kernelRuntimeTestHooks.setKernelForTest(async () =>
			homeAnswer("The inbox is clear."),
		);

		const result = await client.enqueueMessage({
			conversationId: "home:test",
			content: "Check the inbox.",
		});
		expect(result.idempotencyKey).toBeTruthy();
		const { run } = await client.readRun({ runId: result.idempotencyKey });
		expect(run).toMatchObject({
			id: result.run.id,
			conversationId: "home:test",
			status: "completed",
			delegatedTediId: null,
		});
		const messages = await client.readMessages({
			conversationId: "home:test",
			limit: 10,
		});

		expect(messages.messages).toMatchObject([
			{ role: "user", content: "Check the inbox." },
			{ role: "assistant", content: "The inbox is clear." },
		]);
		const events = (await db.read(kernelRuntimeEvents)).filter(
			(event) => event.runId === run.id,
		);
		expect(events).not.toHaveLength(0);
		expect(events).toEqual(
			events.map(() =>
				expect.objectContaining({
					organizationId: ORG_ID,
					delegatedTediId: null,
				}),
			),
		);
	});

	it("dedupes retries by the Home idempotency key", async () => {
		const db = await createKernelRuntimeDb();
		const client = createKernelRuntimeClient(createContext(db));

		await client.enqueueMessage({
			conversationId: "home:test",
			content: "First submit",
			idempotencyKey: "home-retry-1",
		});
		await client.enqueueMessage({
			conversationId: "home:test",
			content: "Retried submit",
			idempotencyKey: "home-retry-1",
		});

		const messages = await client.readMessages({
			conversationId: "home:test",
			limit: 10,
		});
		expect(messages.messages.map((message) => message.role)).toEqual([
			"user",
			"assistant",
		]);
		expect(messages.messages[0]?.content).toBe("First submit");
	});
	it("readRun settles a child failure hidden behind a full page of later activity", async () => {
		const db = await createKernelRuntimeDb();
		const context = createContext(db);
		const client = createKernelRuntimeClient(context);
		kernelRuntimeTestHooks.setDelegateRunnerForTest(async (input) => ({
			childConversationId: "agent:main:main",
			childRunId: input.childRunId,
			status: "queued",
		}));
		const result = await client.enqueueMessage({
			conversationId: "home:test",
			content: "Ask CPO",
			delegateToTediId: "tedi-cpo",
			idempotencyKey: "home-hidden-failure",
		});
		await Promise.all(context.waitUntilPromises);
		const childRunId = (await db.read(kernelRuntimeRuns)).find(
			(run) => run.id === result.run.id,
		)?.childRunId;
		if (!childRunId) throw new Error("Delegation did not bind a child run");
		await db.seed(tediRuntimeEvents, [
			childRuntimeEvent({
				id: "hidden-failure",
				createdAt: "2026-06-06T08:01:00.000Z",
				kind: "run.failed",
				payload: { error: "The worker stopped." },
				runId: childRunId,
				tediId: "tedi-cpo",
			}),
			...Array.from({ length: 30 }, (_, index) =>
				childRuntimeEvent({
					id: `late-tool-${index}`,
					createdAt: "2026-06-06T08:02:00.000Z",
					kind: "tool.completed",
					payload: { name: "read" },
					runId: childRunId,
					tediId: "tedi-cpo",
				}),
			),
		]);
		const { run } = await client.readRun({ runId: result.run.id });
		expect(run.status).toBe("failed");
		expect(run.metadata?.childRunStatus).toBe("failed");
		expect(run.progress?.label).toBe("Failed");
	});
});
