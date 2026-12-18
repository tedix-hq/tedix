import "./__tests__/kernel-runtime-work-mocks";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import * as admissions from "@tedix/db/queries/work-items/admission-record";
import * as attempts from "@tedix/db/queries/work-items/attempt-repository";
import * as childEvidence from "./kernel/child-run-reads";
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
import {
	buildInternalServiceBindingContext,
	predictAgentRunId,
} from "./kernel/runtime-shared";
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

type WaitingContext = BaseContext & { waitUntilPromises: Promise<unknown>[] };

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
	return ["message.completed", "run.completed"].map((kind, index) =>
		childRuntimeEvent({
			createdAt: `2026-06-06T08:01:0${index}.000Z`,
			id: `${runId}:${kind}`,
			kind: kind as "message.completed" | "run.completed",
			payload: index ? { status: "completed" } : { role: "assistant", content },
			runId,
			tediId: "tedi-cpo",
		}),
	);
}

describe("kernel runtime router: delegation", () => {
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
		const person = (headers = new Headers()) => ({
			...createContext(createKernelRuntimeDb(), { userSub: "operator-1" }),
			apiKey: undefined,
			authType: "user" as const,
			userRole: "owner",
			headers,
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

		await send(person(), "home-pick-person");
		// The same person's credential replayed through the MCP gateway, and an
		// API key, are programmatic callers.
		await send(
			person(new Headers({ "X-Tedix-Mcp-Tool-Id": "ask" })),
			"home-pick-mcp",
		);
		await send(createContext(createKernelRuntimeDb()), "home-pick-apikey");

		expect(dispatches.map((dispatch) => dispatch.pickedByPerson)).toEqual([
			true,
			false,
			false,
		]);
		for (const dispatch of dispatches)
			expect(dispatch.metadata).not.toHaveProperty("pickedByPerson");
	});

	it("carries the pick to the tedi only from the dispatch's own argument", () => {
		const supplied = { pickedByPerson: true, homeRunId: "home-1" };
		expect(delegationMetadataForPick(supplied, false)).toEqual({
			homeRunId: "home-1",
		});
		// The turn's model follows the same rule: a model that arrived in the
		// metadata never reaches the tedi, checked or not.
		const withModel = { turnModel: { modelRef: "azure-openai/unchecked" } };
		expect(delegationMetadataForPick(withModel, true)).toEqual({
			pickedByPerson: true,
		});
		expect(
			delegationMetadataForPick(withModel, true, "azure-openai/gpt-6.1-sol"),
		).toEqual({
			pickedByPerson: true,
			turnModel: { modelRef: "azure-openai/gpt-6.1-sol" },
		});
		expect(
			delegationMetadataForPick(withModel, false, "azure-openai/gpt-6.1-sol"),
		).toEqual({});
	});

	it("keeps one tedi session per chat for a picked tedi and a fresh one otherwise", async () => {
		const key = (
			childRunId: string,
			pickedByPerson: boolean,
			extra: { homeConversationId?: string; conversationNotice?: boolean } = {},
		) =>
			delegationSessionKeyForDispatch({
				childRunId,
				pickedByPerson,
				homeConversationId: "home:os:chat-7",
				...extra,
			});
		const first = await key("run-1:delegate:tedi-cpo", true);
		expect(await key("run-2:delegate:tedi-cpo", true)).toBe(first);
		expect(
			await key("run-3:delegate:tedi-cpo", true, {
				homeConversationId: "home:os:chat-8",
			}),
		).not.toBe(first);
		// A retry of the picked turn and a notice about a run the tedi started
		// there continue the same session.
		expect(await key("work-1:retry:1", true)).toBe(first);
		expect(
			await key("agent-run-ended-attempt-1:delegate:tedi-cpo", false, {
				conversationNotice: true,
			}),
		).toBe(first);
		// A delegation Home decided itself keeps a session per run.
		expect(await key("run-4:delegate:tedi-cpo", false)).toBe(
			"agent:main:delegation-run-4_delegate_tedi-cpo",
		);
	});

	it("routes a run-ended notice to the picked tedi in the original chat", async () => {
		const db = createKernelRuntimeDb();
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
		expect(db.events).toContainEqual(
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
		const db = createKernelRuntimeDb();
		const context = createContext(db) as WaitingContext;
		const client = createKernelRuntimeClient(context);
		let finishDelegate: (() => void) | null = null;
		const delegateStarted = vi.fn();
		kernelRuntimeTestHooks.setDelegateRunnerForTest(
			(input) =>
				new Promise((resolve) => {
					delegateStarted(input.childRunId);
					finishDelegate = () =>
						resolve({
							childConversationId: "agent:main:main",
							childRunId: input.childRunId,
							status: "queued",
						});
				}),
		);

		const pending = delegate(
			client,
			"home-nonblocking-delegate-1",
			"Ask the CPO and settle the handoff first",
		);

		// Let the turn run up to the dispatch, which then parks on finishDelegate.
		for (
			let tick = 0;
			tick < 50 && !delegateStarted.mock.calls.length;
			tick++
		) {
			await new Promise((resolve) => setTimeout(resolve, 0));
		}
		expect(delegateStarted).toHaveBeenCalledWith(
			"home-nonblocking-delegate-1:delegate:tedi-cpo",
		);

		// The receipt must not resolve while the dispatch is in flight: deferring
		// it to waitUntil let an isolate eviction drop the handoff silently.
		const settledEarly = await Promise.race([
			pending.then(() => "resolved" as const),
			new Promise<"still-pending">((resolve) =>
				setTimeout(() => resolve("still-pending"), 20),
			),
		]);
		expect(settledEarly).toBe("still-pending");

		finishDelegate?.();
		expect((await pending).status).toBe("queued");

		await Promise.all(context.waitUntilPromises);
	});

	it("reports a terminal Home failure in-band when isolate dispatch fails", async () => {
		const db = createKernelRuntimeDb();
		const context = createContext(db) as WaitingContext;
		const client = createKernelRuntimeClient(context);
		kernelRuntimeTestHooks.setDelegateRunnerForTest(async (input) => ({
			childConversationId: "agent:main:main",
			childRunId: input.childRunId,
			error: "isolate dispatch unavailable",
			status: "failed",
		}));

		const result = await delegate(client, "home-delegate-fail-1");

		// The failure is known before the operator is answered, so the receipt
		// says "failed" instead of claiming the turn was delegated.
		expect(result.status).toBe("failed");
		await Promise.all(context.waitUntilPromises);

		const runSet = await client.readRunSet({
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
			runSet.runSet.runs.find(
				(candidate) => candidate.id === "home-delegate-fail-1",
			),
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

	it("stops a machine caller's reserved brief under the platform default policy", async () => {
		const client = createKernelRuntimeClient(
			createContext(createKernelRuntimeDb()),
		);
		await expect(
			delegate(
				client,
				"home-delegate-reserved-1",
				"Ask CPO to publish the launch post on LinkedIn",
			),
		).rejects.toThrow(/requires a human approval/);
	});

	it.each([
		["empty", "events"],
		["completed", "events"],
		["empty", "mapping"],
	] as const)(
		"reconciles a healthy %s ledger after a child %s outage without false terminal writes",
		async (recovery, outage) => {
			const db = createKernelRuntimeDb();
			const context = createContext(db) as WaitingContext;
			const client = createKernelRuntimeClient(context);
			queueDelegations();
			const result = await delegate(client, "home-outage");
			await Promise.all(context.waitUntilPromises);
			const row = db.runs.find((candidate) => candidate.id === result.run.id)!;
			if (outage === "mapping")
				row.runtimeMetadata = {
					...row.runtimeMetadata,
					dispatch: "workstation-dispatched",
				};
			Object.assign(row, {
				createdAt: "2000-01-01T00:00:00.000Z",
				startedAt: "2000-01-01T00:00:00.000Z",
				updatedAt: "2000-01-01T00:00:00.000Z",
			});
			const before = structuredClone({
				row,
				events: db.events,
				attempts: db.workAttemptRows,
			});
			const readError = new Error(
				"D1_ERROR: Failed to parse body as JSON, got: Error: Network connection lost.",
			);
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
					row,
					events: db.events,
					attempts: db.workAttemptRows,
				}).toEqual(before);
			} finally {
				mapping?.mockRestore();
			}
			db.controls.childRuntimeSelectError = null;
			if (recovery === "completed") {
				db.runtimeEvents.push(
					...childAnswered(
						row.childRunId!,
						"The requested result is verified.",
					),
				);
			}
			if (recovery === "empty") {
				// The first healthy read only stamps the quiet sighting.
				const sighting = await client.readRunSet({
					conversationId: "home:test",
					limit: 10,
				});
				expect(
					sighting.runSet.runs.find((run) => run.id === row.id)?.status,
				).toBe("queued");
				(row.metadata as Record<string, unknown>).staleDispatchObservedAt =
					"2000-01-01T00:00:00.000Z";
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
						error:
							"Delegated child dispatch timed out before the child runtime published events",
						childStillRunning: true,
					},
				},
			});
			expect(db.workAttemptRows).toEqual(before.attempts);
			await expect(client.retryRun({ runId: row.id })).rejects.toThrow(
				/original delegated child may still execute/,
			);
		},
	);

	it("shows only the picked tedi’s answer and keeps its outcome on the run", async () => {
		const db = createKernelRuntimeDb();
		const client = createKernelRuntimeClient({
			...createContext(db, { userSub: "operator-1" }),
			apiKey: undefined,
			authType: "user",
			userRole: "owner",
			headers: new Headers(),
		});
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
		db.runtimeEvents.push(
			...childAnswered(childRunId, `Outcome: needs_follow_up — ${answer}`),
		);

		await client.readRunSet({ conversationId, limit: 10 });
		const { messages } = await client.readMessages({
			conversationId,
			limit: 10,
		});
		expect(
			messages
				.filter((message) => message.role === "assistant")
				.map((message) => message.content),
		).toEqual([answer]);
		const { runSet } = await client.readRunSet({ conversationId, limit: 10 });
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

	it.each([
		// A transient run.failed (e.g. an orphan sweep) followed by a real answer
		// and run.completed must not fail the parent.
		["run.failed then a real completion", "completed", true],
		// A bare run.completed with no answer (dropped runtime) must fail so the
		// operator retries instead of seeing an empty work card.
		["a bare run.completed", "failed", false],
	] as const)(
		"settles the parent after %s as %s",
		async (_shape, status, answered) => {
			const db = createKernelRuntimeDb();
			const client = createKernelRuntimeClient(createContext(db));
			queueDelegations();
			await delegate(client, "home-settle-1");
			const event = (
				id: string,
				kind: Parameters<typeof childRuntimeEvent>[0]["kind"],
				createdAt: string,
				payload: Record<string, unknown>,
			) =>
				childRuntimeEvent({
					createdAt,
					id,
					kind,
					payload,
					runId: "tedi-cpo:mcp:home-settle-1_delegate_tedi-cpo",
					tediId: "tedi-cpo",
				});
			if (answered)
				db.runtimeEvents.push(
					event("child-failed", "run.failed", "2026-06-06T08:01:00.000Z", {
						error: "transient orphan sweep",
					}),
					event(
						"child-message",
						"message.completed",
						"2026-06-06T08:02:00.000Z",
						{
							role: "assistant",
							content: "CPO completed the task.",
						},
					),
				);
			db.runtimeEvents.push(
				event("child-completed", "run.completed", "2026-06-06T08:02:01.000Z", {
					status: "completed",
				}),
			);
			const { runSet } = await client.readRunSet({
				conversationId: "home:test",
				limit: 10,
			});
			expect(
				runSet.runs.find((candidate) => candidate.id === "home-settle-1"),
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
		recoverySpies.push(
			vi
				.spyOn(admissions, "prepareWorkAdmission")
				.mockImplementation(async (_db, input) => {
					const receipt = {
						id: `admission:${input.workItemId}:${input.executorId}`,
						orgId: input.orgId,
						workItemId: input.workItemId,
						executorType: input.executorType,
						executorId: input.executorId,
						workItemVersion: input.expectedWorkItemVersion,
						admissionSpecRevision: input.expectedAdmissionSpecRevision,
						expiresAt: new Date(
							Date.parse(input.now) + input.leaseTtlMs,
						).toISOString(),
						decision: "admitted" as const,
					};
					recoveryAdmissionRows.set(receipt.id, receipt);
					return receipt as never;
				}),
			vi
				.spyOn(attempts, "getWorkAttemptRepositoryAdmission")
				.mockImplementation(async (_db, attempt) => {
					const receipt = recoveryAdmissionRows.get(attempt.admissionId ?? "");
					return (
						receipt &&
						receipt.orgId === attempt.orgId &&
						receipt.workItemId === attempt.workItemId &&
						receipt.executorType === attempt.executorType &&
						receipt.executorId === attempt.executorId
							? structuredClone(receipt)
							: null
					) as never;
				}),
		);
	}
	afterEach(() => {
		for (const spy of recoverySpies.splice(0)) spy.mockRestore();
		recoveryAdmissionRows.clear();
	});

	function reusedWorkRecoveryFixture() {
		installRecoveryAdmissions();
		const db = createKernelRuntimeDb();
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
		db.workItemRows.push(work);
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
		db.runs.push(home);
		db.events.push(
			normalizeKernelRuntimeEventInsert({
				id: "reused-home-input",
				organizationId: ORG_ID,
				conversationId: home.conversationId,
				runId: home.id,
				kind: "message.received",
				payload: { role: "user", content: "Recover existing Work" },
			}),
		);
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
		db.workAttemptRows.push(attempt);
		recoveryAdmissionRows.set("original-admission", {
			id: "original-admission",
			orgId: ORG_ID,
			workItemId: work.id,
			workItemVersion: 2,
			admissionSpecRevision: "fixture-spec",
			executorType: "tedi",
			executorId: "tedi-cpo",
			decision: "admitted",
		});
		db.runtimeEvents.push(
			childRuntimeEvent({
				id: "original-terminal",
				runId: "original-child",
				tediId: "tedi-cpo",
				kind: "run.failed",
				createdAt: "2026-06-06T08:01:00.000Z",
				payload: { status: "failed" },
			}),
		);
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
		return { db, work, home, attempt, context, runner };
	}

	type RecoveryFixture = ReturnType<typeof reusedWorkRecoveryFixture>;
	function retry(
		surface: "route" | "core",
		context: BaseContext,
		workItemId: string,
	) {
		return surface === "route"
			? createKernelRuntimeClient(context).retryDelegation({ workItemId })
			: retryDelegationWorkItem(context, {
					organizationId: ORG_ID,
					workItemId,
				});
	}
	// A refused recovery must not admit, dispatch, or write an Attempt.
	async function expectRefused(
		f: RecoveryFixture,
		action: () => Promise<unknown>,
		error?: RegExp | string | { code: string },
	) {
		const admitted = vi.mocked(admissions.prepareWorkAdmission).mock.calls
			.length;
		const attemptRows = f.db.workAttemptRows.length;
		const rejection = expect(action()).rejects;
		if (error && typeof error === "object" && !(error instanceof RegExp))
			await rejection.toMatchObject(error);
		else await rejection.toThrow(error);
		expect(admissions.prepareWorkAdmission).toHaveBeenCalledTimes(admitted);
		expect(f.runner).not.toHaveBeenCalled();
		expect(f.db.workAttemptRows).toHaveLength(attemptRows);
	}

	it("recovers the complete long original request instead of a truncated stored summary", async () => {
		const f = reusedWorkRecoveryFixture();
		const original = `LEAD: ${"Implementation scope and constraints. ".repeat(500)}\nFinal acceptance: preserve the independent oracle.`;
		f.db.events[0]!.payload = { role: "user", content: original };
		(
			f.home.metadata!.delegationWorkOrder as Record<string, unknown>
		).sourceContent = "LEAD…";
		await retry("core", f.context, f.work.id);
		expect(f.runner).toHaveBeenCalledWith(
			expect.objectContaining({
				content: expect.stringContaining(original),
				metadata: expect.objectContaining({
					delegationWorkOrder: expect.objectContaining({
						sourceContent: expect.stringContaining(original),
					}),
				}),
			}),
		);
	});

	it("does not admit or dispatch recovery if the original request is unavailable", async () => {
		const f = reusedWorkRecoveryFixture();
		f.db.events.length = 0;
		(
			f.home.metadata!.delegationWorkOrder as Record<string, unknown>
		).sourceContent = "LEAD…";
		await expectRefused(
			f,
			() => retry("core", f.context, f.work.id),
			/original request is unavailable/,
		);
	});

	it.each([
		["route", "runtime-only"],
		["core", "runtime-only"],
		["route", "equal dual"],
		["core", "equal dual"],
	] as const)(
		"recovers through %s with a %s Work stamp without rewriting provenance",
		async (surface, stamp) => {
			const f = reusedWorkRecoveryFixture();
			// Producers stamp the Work on runtime metadata only.
			if (stamp === "runtime-only") delete f.home.metadata!.workItemId;
			f.home.runtimeMetadata = {
				source: "kernelRuntime.enqueueMessage",
				workItemId: f.work.id,
			};
			const before = structuredClone(f.home);
			const originalWork = structuredClone(f.work);
			const admission = vi.mocked(admissions.prepareWorkAdmission);
			const admit = admission.getMockImplementation()!;
			// Nothing is written to the Home before admission succeeds.
			const checkedAdmission = vi.fn((...args: Parameters<typeof admit>) => {
				expect(f.home.metadata).toEqual(before.metadata);
				expect(f.home.runtimeMetadata).toEqual(before.runtimeMetadata);
				return admit(...args);
			});
			admission.mockImplementationOnce(checkedAdmission);
			const result = await retry(surface, f.context, f.work.id);
			expect(result.retryCount).toBe(1);
			expect(f.runner).toHaveBeenCalledTimes(1);
			expect(checkedAdmission).toHaveBeenCalledTimes(1);
			expect(f.home.metadata?.workItemId).toBe(f.work.id);
			expect(f.work).toEqual(originalWork);
			expect(f.home.runtimeMetadata).toMatchObject(before.runtimeMetadata!);
		},
	);

	it.each(["route", "core"] as const)(
		"rejects every absent, conflicting or malformed Work stamp through %s before effects",
		async (surface) => {
			const id = "11111111-1111-4111-8111-111111111111";
			const cases: Array<[Record<string, unknown>, Record<string, unknown>]> = [
				[{}, {}],
				[{ workItemId: id }, { workItemId: "foreign-work" }],
				[{ workItemId: "foreign-work" }, { workItemId: id }],
				[{}, { workItemId: "foreign-work" }],
				// Stored JSON cannot hold undefined; an absent stamp is covered above.
				...[null, 42, "", {}, [id]].flatMap(
					(value) =>
						[
							[{ workItemId: id }, { workItemId: value }],
							[{ workItemId: value }, { workItemId: id }],
						] satisfies Array<
							[Record<string, unknown>, Record<string, unknown>]
						>,
				),
			];
			for (const [metadata, runtimeMetadata] of cases) {
				const f = reusedWorkRecoveryFixture();
				delete f.home.metadata!.workItemId;
				Object.assign(f.home.metadata!, metadata);
				f.home.runtimeMetadata = runtimeMetadata;
				await expectRefused(
					f,
					() => retry(surface, f.context, f.work.id),
					"Canonical delegation does not match this Work and Home child",
				);
			}
		},
	);

	it.each([
		"Work org",
		"Attempt org",
		"Attempt Work",
		"external executor",
		"live Attempt",
		"expired Attempt",
		"foreign producer",
		"not canonical reuse",
		"metadata child",
		"Home org",
		"Home Work",
		"Home child",
		"Home tedi",
		"missing admission",
		"admission version",
		"admission spec",
		"not retryable",
		"ceiling",
		"missing terminal",
		"unavailable terminal",
	] as const)(
		"refuses canonical recovery with %s before admission or dispatch",
		async (kind) => {
			const f = reusedWorkRecoveryFixture();
			const proof = f.attempt.metadata!;
			const receipt = recoveryAdmissionRows.get("original-admission")!;
			if (kind === "Work org") f.work.orgId = "foreign-org";
			if (kind === "Attempt org") f.attempt.orgId = "foreign-org";
			if (kind === "Attempt Work") f.attempt.workItemId = "foreign-work";
			if (kind === "external executor")
				Object.assign(f.attempt, {
					executorType: "external_agent",
					executorSessionId: "foreign-session",
					externalSessionKey: "foreign-session-key",
				});
			if (kind === "live Attempt") {
				f.attempt.runtimeState = "running";
				f.attempt.outcome = null;
				f.attempt.finishedAt = null;
			}
			if (kind === "expired Attempt") {
				f.attempt.runtimeState = "expired";
				f.attempt.outcome = "expired";
			}
			if (kind === "foreign producer") proof.source = "foreign-controller";
			if (kind === "not canonical reuse") proof.canonicalWorkItemReuse = false;
			if (kind === "metadata child") proof.childRunId = "foreign-child";
			if (kind === "Home org") f.home.organizationId = "foreign-org";
			if (kind === "Home Work") f.home.metadata!.workItemId = "foreign-work";
			if (kind === "Home child") f.home.childRunId = "foreign-child";
			if (kind === "Home tedi") f.home.delegatedTediId = "foreign-tedi";
			if (kind === "missing admission")
				recoveryAdmissionRows.delete("original-admission");
			if (kind === "admission version") receipt.workItemVersion = 1;
			if (kind === "admission spec") receipt.admissionSpecRevision = "old-spec";
			if (kind === "not retryable") proof.retryable = false;
			if (kind === "ceiling") proof.retryCount = 3;
			if (kind === "missing terminal") f.db.runtimeEvents.length = 0;
			if (kind === "unavailable terminal")
				f.db.controls.childRuntimeSelectError = new Error("D1 unavailable");
			await expectRefused(f, () => retry("route", f.context, f.work.id));
		},
	);

	it.each(["foreign", "live"] as const)(
		"never skips a newer %s Attempt to recover an older canonical binding",
		async (kind) => {
			const f = reusedWorkRecoveryFixture();
			const newer = runningWorkAttempt(f.work.id, "tedi-cpo", "new-child");
			newer.startedAt = "2026-06-06T08:02:00.000Z";
			newer.attemptNumber = 2;
			if (kind === "foreign")
				Object.assign(newer, {
					executorType: "external_agent",
					executorSessionId: "foreign-session",
					externalSessionKey: "foreign-session-key",
				});
			f.db.workAttemptRows.unshift(newer);
			await expectRefused(
				f,
				() => retry("route", f.context, f.work.id),
				/canonical failed delegation/,
			);
		},
	);

	it.each(["route", "core"] as const)(
		"requires actual Home EDIT rather than READ through %s",
		async (surface) => {
			const f = reusedWorkRecoveryFixture();
			f.db.grantRows.push(
				grantRow({
					access: "read",
					conversationId: f.home.conversationId,
					userId: "viewer",
				}),
			);
			const context = createContext(f.db, { userSub: "viewer" });
			await expectRefused(f, () => retry(surface, context, f.work.id), {
				code: "FORBIDDEN",
			});
		},
	);

	it("never falls back from a denied nonnull creation conversation to an editable ledger Home", async () => {
		const f = reusedWorkRecoveryFixture();
		f.work.sourceSessionKey = "home:creation";
		f.work.metadata = { homeRunId: f.home.id, delegatedTediId: "tedi-cpo" };
		f.db.grantRows.push(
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
		);
		const context = createContext(f.db, { userSub: "viewer" });
		await expectRefused(f, () => retry("route", context, f.work.id), {
			code: "FORBIDDEN",
		});
	});

	it("refuses route-to-core conversation drift after authorization", async () => {
		const f = reusedWorkRecoveryFixture();
		const lookup = vi.mocked(attempts.getWorkAttemptRepositoryAdmission);
		const original = lookup.getMockImplementation()!;
		let calls = 0;
		lookup.mockImplementation(async (...args) => {
			const receipt = await original(...args);
			if (++calls === 2) f.home.conversationId = "foreign-conversation";
			return receipt;
		});
		try {
			await expectRefused(
				f,
				() => retry("route", f.context, f.work.id),
				/changed after authorization/,
			);
		} finally {
			lookup.mockImplementation(original);
		}
	});

	it.each([
		"version",
		"spec",
		"child",
		"tedi",
		"conversation",
		"newer Attempt",
	] as const)(
		"freshly refuses %s drift after the terminal read and before admission",
		async (kind) => {
			const f = reusedWorkRecoveryFixture();
			const original = childEvidence.readChildRunEvidenceRows;
			const spy = vi
				.spyOn(childEvidence, "readChildRunEvidenceRows")
				.mockImplementation(async (...args) => {
					const evidence = await original(...args);
					if (kind === "version") f.work.version++;
					if (kind === "spec") f.work.admissionSpecRevision = "new-spec";
					if (kind === "child") f.home.childRunId = "foreign-child";
					if (kind === "tedi") f.home.delegatedTediId = "foreign-tedi";
					if (kind === "conversation")
						f.home.conversationId = "foreign-conversation";
					if (kind === "newer Attempt") {
						const newer = runningWorkAttempt(
							f.work.id,
							"tedi-cpo",
							"new-child",
						);
						newer.startedAt = "2026-06-06T08:02:00.000Z";
						f.db.workAttemptRows.unshift(newer);
					}
					return evidence;
				});
			try {
				const admitted = vi.mocked(admissions.prepareWorkAdmission).mock.calls
					.length;
				await expect(retry("route", f.context, f.work.id)).rejects.toThrow();
				expect(admissions.prepareWorkAdmission).toHaveBeenCalledTimes(admitted);
				expect(f.runner).not.toHaveBeenCalled();
			} finally {
				spy.mockRestore();
			}
		},
	);

	it("retains server recovery provenance on the next fresh Attempt without rewriting creation fields", async () => {
		const f = reusedWorkRecoveryFixture();
		const origin = structuredClone(f.work);
		await retry("route", f.context, f.work.id);
		const next = f.db.workAttemptRows.at(-1)!;
		expect(next.metadata).toMatchObject({
			source: "kernelRuntime.retryDelegation",
			homeRunId: f.home.id,
			childRunId: next.runId,
			canonicalWorkItemReuse: true,
			recovery: true,
			retryCount: 1,
		});
		expect(f.work).toEqual(origin);
		next.runtimeState = "failed";
		next.outcome = "failed";
		next.finishedAt = new Date(Date.parse(next.startedAt) + 1000).toISOString();
		// The shared select fake keeps insertion order; model the query's latest-first contract.
		f.db.workAttemptRows.sort(
			(a, b) =>
				b.startedAt.localeCompare(a.startedAt) || b.id.localeCompare(a.id),
		);
		const binding = await resolveDelegationRecoveryBinding(f.context, {
			organizationId: ORG_ID,
			workItemId: f.work.id,
		});
		expect(binding.homeRun.id).toBe(f.home.id);
		expect(binding.previousTediId).toBe(next.executorId);
	});
});
