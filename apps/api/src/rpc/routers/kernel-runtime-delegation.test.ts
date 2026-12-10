import "./__tests__/kernel-runtime-work-mocks";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import * as admissions from "@tedix/db/queries/work-items/admissions";
import * as attempts from "@tedix/db/queries/work-items/attempts";
import * as childEvidence from "./kernel/child-run-reads";
import {
	retryDelegationWorkItem,
	resolveDelegationRecoveryBinding,
} from "./kernel-runtime/control-proposals";
import * as eventQueries from "@tedix/db/queries/kernel-runtime-events";
import type { BaseContext } from "../orpc";
import {
	delegationMetadataForPick,
	delegationSessionKeyForDispatch,
	kernelRuntimeTestHooks,
} from "./kernel-runtime/policy-normalization";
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

describe("kernel runtime router: delegation", () => {
	it("delegates explicit Home turns through a linked child tedi run", async () => {
		const db = createKernelRuntimeDb();
		const client = createKernelRuntimeClient(createContext(db));
		kernelRuntimeTestHooks.setDelegateRunnerForTest(async (input) => ({
			childConversationId: "agent:main:main",
			childRunId: input.childRunId,
			status: "queued",
		}));

		const result = await client.enqueueMessage({
			conversationId: "home:test",
			content: "Ask the CPO to validate the deploy plan",
			delegateToTediId: "tedi-cpo",
			idempotencyKey: "home-delegate-1",
		});

		// The linked child id now comes from the settled dispatch result rather
		// than an optimistic prediction, so the run row can never reference a
		// child the runtime never minted.
		expect(result).toMatchObject({
			status: "queued",
			run: {
				delegatedTediId: "tedi-cpo",
				childRunId: "home-delegate-1:delegate:tedi-cpo",
			},
			assistantMessage: {
				content: expect.stringContaining("delegated this Home turn"),
			},
		});
		expect(
			db.events.some(
				(event) =>
					event.delegatedTediId === "tedi-cpo" &&
					event.childRunId === "home-delegate-1:delegate:tedi-cpo",
			),
		).toBe(true);
		// The directed-delegation insert synthesizes a `kernelRoute` (gated on
		// `delegateToTediId`): a directed `queued` run never runs the route planner
		// and is never patched by the `WHERE status="running"` writer-back, so this
		// is the only place the Tedix OS rail's decision chip gets a route to render.
		expect(db.runs[0]?.metadata).toMatchObject({
			delegationWorkOrder: {
				kind: "tedi.delegate",
				targetTediId: "tedi-cpo",
				executionRequirement: {
					surface: "native",
					fallbackSurface: "workstation",
				},
			},
			kernelRoute: {
				routeKind: "delegate_tedi",
				source: "explicit",
				confidence: 1,
				risk: "low",
			},
		});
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
		for (const dispatch of dispatches) {
			expect(dispatch.metadata).not.toHaveProperty("pickedByPerson");
			expect(dispatch.metadata).toMatchObject({
				source: "kernelRuntime.delegate",
				homeConversationId: "home:os:chat-7",
			});
		}
	});

	it("carries the pick to the tedi only from the dispatch's own argument", () => {
		const supplied = { pickedByPerson: true, homeRunId: "home-1" };
		expect(delegationMetadataForPick(supplied, true)).toEqual({
			pickedByPerson: true,
			homeRunId: "home-1",
		});
		expect(delegationMetadataForPick(supplied, false)).toEqual({
			homeRunId: "home-1",
		});
		expect(delegationMetadataForPick(supplied, undefined)).toEqual({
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
			homeConversationId = "home:os:chat-7",
		) =>
			delegationSessionKeyForDispatch({
				childRunId,
				pickedByPerson,
				homeConversationId,
			});
		const first = await key("run-1:delegate:tedi-cpo", true);
		expect(first).toMatch(/^agent:main:chat-[0-9a-f]{32}$/);
		expect(await key("run-2:delegate:tedi-cpo", true)).toBe(first);
		expect(
			await key("run-3:delegate:tedi-cpo", true, "home:os:chat-8"),
		).not.toBe(first);
		// A retry of the picked turn and a notice about a run the tedi started
		// there continue the same session.
		expect(await key("work-1:retry:1", true)).toBe(first);
		expect(
			await delegationSessionKeyForDispatch({
				childRunId: "agent-run-ended-attempt-1:delegate:tedi-cpo",
				pickedByPerson: false,
				conversationNotice: true,
				homeConversationId: "home:os:chat-7",
			}),
		).toBe(first);
		// A delegation Home decided itself keeps a session per run.
		expect(await key("run-4:delegate:tedi-cpo", false)).toBe(
			"agent:main:delegation-run-4_delegate_tedi-cpo",
		);
	});

	it("returns the picked tedi's run-ended reply to the original chat", async () => {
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
		const result = await enqueueHomeMessage(
			buildInternalServiceBindingContext(context, ORG_ID),
			notice!,
		);
		expect(result).toMatchObject({
			status: "queued",
			conversationId,
			run: { delegatedTediId: "tedi-cpo", childRunId },
		});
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

		const answer = "I got the result. The button was renamed successfully.";
		db.runtimeEvents.push(
			childRuntimeEvent({
				createdAt: "2026-06-06T08:01:00.000Z",
				id: "notice-answer",
				kind: "message.completed",
				payload: { role: "assistant", content: answer },
				runId: childRunId,
				tediId: "tedi-cpo",
			}),
			childRuntimeEvent({
				createdAt: "2026-06-06T08:01:01.000Z",
				id: "notice-completed",
				kind: "run.completed",
				payload: { status: "completed" },
				runId: childRunId,
				tediId: "tedi-cpo",
			}),
		);
		const client = createKernelRuntimeClient(context);
		await client.readRunSet({ conversationId, limit: 10 });
		const { messages } = await client.readMessages({
			conversationId,
			limit: 10,
		});
		expect(
			messages
				.filter(({ role }) => role === "assistant")
				.map(({ content }) => content),
		).toEqual([answer]);
	});

	it("settles the delegated isolate dispatch before returning the Home receipt", async () => {
		const db = createKernelRuntimeDb();
		const context = createContext(db) as BaseContext & {
			waitUntilPromises: Promise<unknown>[];
		};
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

		const pending = client.enqueueMessage({
			conversationId: "home:test",
			content: "Ask the CPO and settle the handoff first",
			delegateToTediId: "tedi-cpo",
			idempotencyKey: "home-nonblocking-delegate-1",
		});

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

		// The receipt must not resolve while that dispatch is still in flight.
		// Deferring the handoff to waitUntil is what let an isolate eviction take
		// the inject, the ledger seed-writes and the failure recorder with it
		// while the operator was told the work had been delegated.
		const settledEarly = await Promise.race([
			pending.then(() => "resolved" as const),
			new Promise<"still-pending">((resolve) =>
				setTimeout(() => resolve("still-pending"), 20),
			),
		]);
		expect(settledEarly).toBe("still-pending");

		finishDelegate?.();
		const result = await pending;

		// Only the ledger admission and the auto-title dispatch remain on the
		// background queue; the dispatch itself is no longer there.
		expect(context.waitUntilPromises).toHaveLength(1);
		expect(result).toMatchObject({
			status: "queued",
			run: {
				childRunId: "home-nonblocking-delegate-1:delegate:tedi-cpo",
			},
		});
		await Promise.all(context.waitUntilPromises);
	});

	it("reports a terminal Home failure in-band when isolate dispatch fails", async () => {
		const db = createKernelRuntimeDb();
		const context = createContext(db) as BaseContext & {
			waitUntilPromises: Promise<unknown>[];
		};
		const client = createKernelRuntimeClient(context);
		kernelRuntimeTestHooks.setDelegateRunnerForTest(async (input) => ({
			childConversationId: "agent:main:main",
			childRunId: input.childRunId,
			error: "isolate dispatch unavailable",
			status: "failed",
		}));

		const result = await client.enqueueMessage({
			conversationId: "home:test",
			content: "Ask CPO and surface dispatch failure",
			delegateToTediId: "tedi-cpo",
			idempotencyKey: "home-delegate-fail-1",
		});

		// The failure is known before the operator is answered, so the receipt
		// says "failed" instead of claiming the turn was delegated.
		expect(result.status).toBe("failed");
		await Promise.all(context.waitUntilPromises);

		const runSet = await client.readRunSet({
			conversationId: "home:test",
			limit: 10,
		});
		const run = runSet.runSet.runs.find(
			(candidate) => candidate.id === "home-delegate-fail-1",
		);
		expect(run).toMatchObject({
			id: "home-delegate-fail-1",
			status: "failed",
			progress: {
				label: "Failed",
			},
			metadata: {
				childRunStatus: "queued",
				delegationFailure: {
					ok: false,
					status: "failed",
					reason: "dispatch_failed",
					error: "isolate dispatch unavailable",
					retryable: false,
					childStillRunning: true,
				},
			},
		});

		// Summary mode: same runs, metadata bags and the
		// approval-mirror projection shed — a scanning agent keeps identity,
		// status, timing, and progress without the per-run JSON bulk.
		const compactSet = await client.readRunSet({
			conversationId: "home:test",
			limit: 10,
			summary: true,
		});
		const compactRun = compactSet.runSet.runs.find(
			(candidate) => candidate.id === "home-delegate-fail-1",
		);
		expect(compactRun).toMatchObject({
			id: "home-delegate-fail-1",
			status: "failed",
			progress: { label: "Failed" },
		});
		expect(compactRun?.metadata).toBeUndefined();
		expect(compactSet.runSet.approvalMirrors).toBeUndefined();

		const messages = await client.readMessages({
			conversationId: "home:test",
			limit: 10,
		});
		// One delegation = one row: the dispatch-failure turn's prose was a
		// template over (status, preview) and the turn ahead of it already
		// carries this child run's delegation metadata — the row Tedix OS builds the
		// receipt from — so the restatement no longer renders as its own turn.
		expect(
			messages.messages.some((message) =>
				message.id.includes("async-completion"),
			),
		).toBe(false);
		// The failure is not lost: it lands on the surviving delegation turn's
		// metadata, which is exactly what the receipt row renders (status label
		// + error + preview).
		const delegationTurn = messages.messages.find(
			(message) => message.role === "assistant" && message.childRunId != null,
		);
		expect(delegationTurn).toMatchObject({
			role: "assistant",
			delegatedTediId: "tedi-cpo",
			metadata: {
				metadata: {
					childRunStatus: "queued",
					delegationFailure: {
						ok: false,
						status: "failed",
						reason: "dispatch_failed",
						error: "isolate dispatch unavailable",
						retryable: false,
						childStillRunning: true,
					},
				},
			},
		});
		// The prose stays verbatim in the append-only ledger — only the rendered
		// transcript collapses it.
		const ledgerRow = db.events.find((event) =>
			event.id.includes("delegation-dispatch-failed"),
		);
		const ledgerContent = (ledgerRow?.payload as { content?: string } | null)
			?.content;
		expect(ledgerContent).toContain("I couldn't finish this request.");
		expect(ledgerContent).not.toContain("isolate dispatch unavailable");
		expect(
			(
				(ledgerRow?.payload as { metadata?: Record<string, unknown> } | null)
					?.metadata ?? {}
			).homeNarration,
		).toBe("delegation_status_only");
	});

	it("stops a machine caller's reserved brief under the platform default policy", async () => {
		const client = createKernelRuntimeClient(
			createContext(createKernelRuntimeDb()),
		);
		await expect(
			client.enqueueMessage({
				conversationId: "home:test",
				content: "Ask CPO to publish the launch post on LinkedIn",
				delegateToTediId: "tedi-cpo",
				idempotencyKey: "home-delegate-reserved-1",
			}),
		).rejects.toThrow(/requires a human approval/);
	});

	it("reconciles stale delegated isolate dispatch rows into terminal Home failures", async () => {
		const db = createKernelRuntimeDb();
		const context = createContext(db) as BaseContext & {
			waitUntilPromises: Promise<unknown>[];
		};
		const client = createKernelRuntimeClient(context);
		kernelRuntimeTestHooks.setDelegateRunnerForTest(async (input) => ({
			childConversationId: "agent:main:main",
			childRunId: input.childRunId,
			status: "queued",
		}));

		const result = await client.enqueueMessage({
			conversationId: "home:test",
			content: "Ask CPO and reconcile if child dispatch never reports back",
			delegateToTediId: "tedi-cpo",
			idempotencyKey: "home-delegate-stale-1",
		});

		expect(result.status).toBe("queued");
		await Promise.all(context.waitUntilPromises);
		const runRow = db.runs.find((candidate) => candidate.id === result.run.id);
		expect(runRow).toBeTruthy();
		Object.assign(runRow ?? {}, {
			createdAt: "2000-01-01T00:00:00.000Z",
			startedAt: "2000-01-01T00:00:00.000Z",
			updatedAt: "2000-01-01T00:00:00.000Z",
		});

		const attemptsBeforeTimeout = structuredClone(db.workAttemptRows);
		// One empty event page is a sighting, not a verdict: the row stays live
		// with the sighting stamped, and a second quiet look a minute later seals it.
		const firstLook = await client.readRunSet({
			conversationId: "home:test",
			limit: 10,
		});
		expect(
			firstLook.runSet.runs.find(
				(candidate) => candidate.id === "home-delegate-stale-1",
			)?.status,
		).toBe("queued");
		const stamped = (runRow?.metadata ?? {}) as Record<string, unknown>;
		expect(typeof stamped.staleDispatchObservedAt).toBe("string");
		stamped.staleDispatchObservedAt = "2000-01-01T00:00:00.000Z";
		const runSet = await client.readRunSet({
			conversationId: "home:test",
			limit: 10,
		});
		const run = runSet.runSet.runs.find(
			(candidate) => candidate.id === "home-delegate-stale-1",
		);
		expect(run).toMatchObject({
			id: "home-delegate-stale-1",
			status: "failed",
			progress: {
				label: "Failed",
			},
			metadata: {
				childRunStatus: "queued",
				delegationFailure: {
					ok: false,
					status: "failed",
					reason: "dispatch_failed",
					error:
						"Delegated child dispatch timed out before the child runtime published events",
					retryable: false,
					childStillRunning: true,
				},
				source: "kernelRuntime.delegateDispatch",
			},
		});

		expect(db.workAttemptRows).toEqual(attemptsBeforeTimeout);
		await client.readRunSet({ conversationId: "home:test", limit: 10 });
		expect(db.workAttemptRows).toEqual(attemptsBeforeTimeout);
		await expect(client.retryRun({ runId: result.run.id })).rejects.toThrow(
			/original delegated child may still execute/,
		);

		const messages = await client.readMessages({
			conversationId: "home:test",
			limit: 10,
		});
		// Prose collapsed into the receipt row; the timeout cause is carried by
		// the structured metadata the receipt renders from, not by a second
		// full-height turn restating it.
		expect(
			messages.messages.some((message) =>
				message.id.includes("async-completion"),
			),
		).toBe(false);
		expect(
			messages.messages.find(
				(message) => message.role === "assistant" && message.childRunId != null,
			),
		).toMatchObject({
			role: "assistant",
			delegatedTediId: "tedi-cpo",
			metadata: {
				metadata: {
					childRunStatus: "queued",
					delegationFailure: {
						ok: false,
						status: "failed",
						reason: "dispatch_failed",
						error:
							"Delegated child dispatch timed out before the child runtime published events",
						retryable: false,
						childStillRunning: true,
					},
				},
			},
		});
	});

	it.each([
		["empty", "events"],
		["completed", "events"],
		["empty", "mapping"],
	] as const)(
		"reconciles a healthy %s ledger after a child %s outage without false terminal writes",
		async (recovery, outage) => {
			const db = createKernelRuntimeDb();
			const context = createContext(db) as BaseContext & {
				waitUntilPromises: Promise<unknown>[];
			};
			const client = createKernelRuntimeClient(context);
			kernelRuntimeTestHooks.setDelegateRunnerForTest(async (input) => ({
				childConversationId: "agent:main:main",
				childRunId: input.childRunId,
				status: "queued",
			}));
			const result = await client.enqueueMessage({
				conversationId: "home:test",
				content: "Ask CPO to check the result",
				delegateToTediId: "tedi-cpo",
				idempotencyKey: "home-outage",
			});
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
							.spyOn(eventQueries, "getChatDispatchMappingByIdempotencyKey")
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
					childRuntimeEvent({
						id: "outage-answer",
						kind: "message.completed",
						createdAt: "2026-06-06T08:01:00.000Z",
						payload: {
							role: "assistant",
							content: "The requested result is verified.",
						},
						runId: row.childRunId!,
						tediId: "tedi-cpo",
					}),
					childRuntimeEvent({
						id: "outage-completed",
						kind: "run.completed",
						createdAt: "2026-06-06T08:01:01.000Z",
						runId: row.childRunId!,
						tediId: "tedi-cpo",
					}),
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
			expect(
				recovered.runSet.runs.find((run) => run.id === row.id)?.status,
			).toBe(recovery === "completed" ? "completed" : "failed");
			if (recovery === "empty")
				expect(db.workAttemptRows).toEqual(before.attempts);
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
		expect(queued.assistantMessage).toMatchObject({
			content: "",
			metadata: { metadata: { homeNarration: "delegation_ack" } },
		});

		const answer = "The deploy plan still needs a rollback step.";
		db.runtimeEvents.push(
			childRuntimeEvent({
				createdAt: "2026-06-06T08:01:00.000Z",
				id: "picked-tedi-answer",
				kind: "message.completed",
				payload: {
					role: "assistant",
					content: `Outcome: needs_follow_up — ${answer}`,
				},
				runId: childRunId,
				tediId: "tedi-cpo",
			}),
			childRuntimeEvent({
				createdAt: "2026-06-06T08:01:01.000Z",
				id: "picked-tedi-completed",
				kind: "run.completed",
				payload: { status: "completed" },
				runId: childRunId,
				tediId: "tedi-cpo",
			}),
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

	it("enriches delegated Home messages with child runtime status", async () => {
		const db = createKernelRuntimeDb();
		const client = createKernelRuntimeClient(createContext(db));
		kernelRuntimeTestHooks.setDelegateRunnerForTest(async (input) => ({
			childConversationId: "agent:main:main",
			childRunId: input.childRunId,
			status: "queued",
		}));

		await client.enqueueMessage({
			conversationId: "home:test",
			content: "Ask the CPO to validate the deploy plan",
			delegateToTediId: "tedi-cpo",
			idempotencyKey: "home-delegate-status-1",
		});
		// Genuine completion: both message.completed (substantive result) and
		// run.completed present so the disposition gate reports completed.
		db.runtimeEvents.push(
			childRuntimeEvent({
				createdAt: "2026-06-06T08:01:00.000Z",
				id: "runtime-child-message-status-1",
				kind: "message.completed",
				payload: { role: "assistant", content: "Deploy plan validated." },
				runId: "tedi-cpo:mcp:home-delegate-status-1_delegate_tedi-cpo",
				tediId: "tedi-cpo",
			}),
			childRuntimeEvent({
				createdAt: "2026-06-06T08:01:01.000Z",
				id: "runtime-child-completed",
				kind: "run.completed",
				payload: { status: "completed" },
				runId: "tedi-cpo:mcp:home-delegate-status-1_delegate_tedi-cpo",
				tediId: "tedi-cpo",
			}),
		);

		const messages = await client.readMessages({
			conversationId: "home:test",
			limit: 10,
		});
		const assistant = messages.messages.find(
			(message) => message.role === "assistant",
		);
		const nestedMetadata = assistant?.metadata?.metadata as
			| Record<string, unknown>
			| undefined;

		expect(nestedMetadata).toMatchObject({
			childRunId: "tedi-cpo:mcp:home-delegate-status-1_delegate_tedi-cpo",
			childRunLatestEventKind: "run.completed",
			childRunStatus: "completed",
		});
	});

	it("settles parent as completed when child has run.failed THEN run.completed (race guard)", async () => {
		// Bug A: a transient run.failed event (e.g. orphan-sweep) followed by a real
		// run.completed for the same child run_id must resolve to completed, not failed.
		// The event rows are DESC-ordered on read; run.completed (chronologically later)
		// appears first so the primary mechanism already handles this, but the race
		// guard in summarizeChildRuntimeEvents also covers the reverse DESC case.
		const db = createKernelRuntimeDb();
		const client = createKernelRuntimeClient(createContext(db));
		kernelRuntimeTestHooks.setDelegateRunnerForTest(async (input) => ({
			childConversationId: "agent:main:main",
			childRunId: input.childRunId,
			status: "queued",
		}));

		await client.enqueueMessage({
			conversationId: "home:test",
			content: "Ask CPO, expect race-guard to protect completion",
			delegateToTediId: "tedi-cpo",
			idempotencyKey: "home-race-guard-1",
		});
		const childRunId = "tedi-cpo:mcp:home-race-guard-1_delegate_tedi-cpo";
		// run.failed appears chronologically first (e.g. transient orphan-sweep at T1)
		// then run.completed at T2 with a real message.completed.
		db.runtimeEvents.push(
			childRuntimeEvent({
				createdAt: "2026-06-06T08:01:00.000Z",
				id: "child-race-failed",
				kind: "run.failed",
				payload: { error: "transient orphan sweep" },
				runId: childRunId,
				tediId: "tedi-cpo",
			}),
			childRuntimeEvent({
				createdAt: "2026-06-06T08:02:00.000Z",
				id: "child-race-message",
				kind: "message.completed",
				payload: { role: "assistant", content: "CPO completed the task." },
				runId: childRunId,
				tediId: "tedi-cpo",
			}),
			childRuntimeEvent({
				createdAt: "2026-06-06T08:02:01.000Z",
				id: "child-race-completed",
				kind: "run.completed",
				payload: null,
				runId: childRunId,
				tediId: "tedi-cpo",
			}),
		);

		const runSet = await client.readRunSet({
			conversationId: "home:test",
			limit: 10,
		});
		const run = runSet.runSet.runs.find(
			(candidate) => candidate.id === "home-race-guard-1",
		);
		expect(run).toMatchObject({
			id: "home-race-guard-1",
			status: "completed",
			metadata: {
				childRunStatus: "completed",
			},
		});
	});

	it("treats run.completed with no substantive result as failed (disposition gate)", async () => {
		// Bug B: a bare run.completed with no message.completed, no artifact.created,
		// and no preview (the dropped-runtime/succeededLost shape) must not surface as
		// a clean completed — it produced no answer, so it should fail so the operator
		// knows to retry rather than seeing an empty work card.
		const db = createKernelRuntimeDb();
		const client = createKernelRuntimeClient(createContext(db));
		kernelRuntimeTestHooks.setDelegateRunnerForTest(async (input) => ({
			childConversationId: "agent:main:main",
			childRunId: input.childRunId,
			status: "queued",
		}));

		await client.enqueueMessage({
			conversationId: "home:test",
			content: "Ask CPO, child drops with empty completion",
			delegateToTediId: "tedi-cpo",
			idempotencyKey: "home-disposition-gate-1",
		});
		const childRunId = "tedi-cpo:mcp:home-disposition-gate-1_delegate_tedi-cpo";
		// Only run.completed with no message.completed, no artifact.created, no
		// substantive payload content — the succeededLost / dropped-runtime shape.
		db.runtimeEvents.push(
			childRuntimeEvent({
				createdAt: "2026-06-06T08:01:00.000Z",
				id: "child-bare-completed",
				kind: "run.completed",
				payload: { status: "completed" },
				runId: childRunId,
				tediId: "tedi-cpo",
			}),
		);

		const runSet = await client.readRunSet({
			conversationId: "home:test",
			limit: 10,
		});
		const run = runSet.runSet.runs.find(
			(candidate) => candidate.id === "home-disposition-gate-1",
		);
		expect(run).toMatchObject({
			id: "home-disposition-gate-1",
			status: "failed",
			metadata: {
				childRunStatus: "failed",
			},
		});
	});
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

	it("recovers the complete long original request instead of a truncated stored summary", async () => {
		const f = reusedWorkRecoveryFixture();
		const original = `LEAD: ${"Implementation scope and constraints. ".repeat(500)}\nFinal acceptance: preserve the independent oracle.`;
		f.db.events[0]!.payload = { role: "user", content: original };
		(
			f.home.metadata!.delegationWorkOrder as Record<string, unknown>
		).sourceContent = "LEAD…";
		await retryDelegationWorkItem(f.context, {
			organizationId: ORG_ID,
			workItemId: f.work.id,
		});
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
		const admissionCalls = vi.mocked(admissions.prepareWorkAdmission).mock.calls
			.length;
		await expect(
			retryDelegationWorkItem(f.context, {
				organizationId: ORG_ID,
				workItemId: f.work.id,
			}),
		).rejects.toThrow(/original request is unavailable/);
		expect(admissions.prepareWorkAdmission).toHaveBeenCalledTimes(
			admissionCalls,
		);
		expect(f.runner).not.toHaveBeenCalled();
		expect(f.db.workAttemptRows).toHaveLength(1);
	});

	it.each(["route", "core"] as const)(
		"recovers NULL-origin canonical Work through %s using its actual failed tedi ledger",
		async (surface) => {
			const f = reusedWorkRecoveryFixture();
			const origin = structuredClone(f.work);
			const result =
				surface === "route"
					? await createKernelRuntimeClient(f.context).retryDelegation({
							workItemId: f.work.id,
						})
					: await retryDelegationWorkItem(f.context, {
							organizationId: ORG_ID,
							workItemId: f.work.id,
						});
			expect(result.retryCount).toBe(1);
			expect(f.runner).toHaveBeenCalledTimes(1);
			expect(f.work).toEqual(origin);
		},
	);

	it.each(["route", "core"] as const)(
		"recovers producer-shaped runtime-only Work stamp through %s",
		async (surface) => {
			const f = reusedWorkRecoveryFixture();
			delete f.home.metadata!.workItemId;
			f.home.runtimeMetadata = {
				source: "kernelRuntime.enqueueMessage",
				workItemId: f.work.id,
			};
			const before = structuredClone(f.home);
			const originalWork = structuredClone(f.work);
			const admission = vi.mocked(admissions.prepareWorkAdmission);
			const admit = admission.getMockImplementation()!;
			const checkedAdmission = vi.fn((...args: Parameters<typeof admit>) => {
				expect(f.home.metadata).not.toHaveProperty("workItemId");
				expect(f.home.runtimeMetadata).toEqual(before.runtimeMetadata);
				return admit(...args);
			});
			admission.mockImplementationOnce(checkedAdmission);
			const result =
				surface === "route"
					? await createKernelRuntimeClient(f.context).retryDelegation({
							workItemId: f.work.id,
						})
					: await retryDelegationWorkItem(f.context, {
							organizationId: ORG_ID,
							workItemId: f.work.id,
						});
			expect(result.retryCount).toBe(1);
			expect(f.runner).toHaveBeenCalledTimes(1);
			expect(checkedAdmission).toHaveBeenCalledTimes(1);
			expect(f.home.metadata?.workItemId).toBe(f.work.id);
			expect(f.work).toEqual(originalWork);
			expect(f.home.runtimeMetadata).toMatchObject(before.runtimeMetadata!);
		},
	);

	it.each(["route", "core"] as const)(
		"accepts equal dual Work stamps through %s without changing provenance",
		async (surface) => {
			const f = reusedWorkRecoveryFixture();
			f.home.runtimeMetadata = { workItemId: f.work.id };
			const result =
				surface === "route"
					? await createKernelRuntimeClient(f.context).retryDelegation({
							workItemId: f.work.id,
						})
					: await retryDelegationWorkItem(f.context, {
							organizationId: ORG_ID,
							workItemId: f.work.id,
						});
			expect(result.retryCount).toBe(1);
			expect(f.runner).toHaveBeenCalledTimes(1);
			expect(f.home.metadata?.workItemId).toBe(f.work.id);
			expect(f.home.runtimeMetadata?.workItemId).toBe(f.work.id);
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
				const before = vi.mocked(admissions.prepareWorkAdmission).mock.calls
					.length;
				await expect(
					surface === "route"
						? createKernelRuntimeClient(f.context).retryDelegation({
								workItemId: f.work.id,
							})
						: retryDelegationWorkItem(f.context, {
								organizationId: ORG_ID,
								workItemId: f.work.id,
							}),
				).rejects.toThrow(
					"Canonical delegation does not match this Work and Home child",
				);
				expect(admissions.prepareWorkAdmission).toHaveBeenCalledTimes(before);
				expect(f.runner).not.toHaveBeenCalled();
				expect(f.db.workAttemptRows).toHaveLength(1);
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
			const before = vi.mocked(admissions.prepareWorkAdmission).mock.calls
				.length;
			await expect(
				createKernelRuntimeClient(f.context).retryDelegation({
					workItemId: f.work.id,
				}),
			).rejects.toThrow();
			expect(admissions.prepareWorkAdmission).toHaveBeenCalledTimes(before);
			expect(f.runner).not.toHaveBeenCalled();
			expect(f.db.workAttemptRows).toHaveLength(1);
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
			const before = vi.mocked(admissions.prepareWorkAdmission).mock.calls
				.length;
			await expect(
				createKernelRuntimeClient(f.context).retryDelegation({
					workItemId: f.work.id,
				}),
			).rejects.toThrow(/canonical failed delegation/);
			expect(admissions.prepareWorkAdmission).toHaveBeenCalledTimes(before);
			expect(f.runner).not.toHaveBeenCalled();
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
			const before = vi.mocked(admissions.prepareWorkAdmission).mock.calls
				.length;
			const action =
				surface === "route"
					? createKernelRuntimeClient(context).retryDelegation({
							workItemId: f.work.id,
						})
					: retryDelegationWorkItem(context, {
							organizationId: ORG_ID,
							workItemId: f.work.id,
						});
			await expect(action).rejects.toMatchObject({ code: "FORBIDDEN" });
			expect(admissions.prepareWorkAdmission).toHaveBeenCalledTimes(before);
			expect(f.runner).not.toHaveBeenCalled();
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
		const before = vi.mocked(admissions.prepareWorkAdmission).mock.calls.length;
		await expect(
			createKernelRuntimeClient(
				createContext(f.db, { userSub: "viewer" }),
			).retryDelegation({ workItemId: f.work.id }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(admissions.prepareWorkAdmission).toHaveBeenCalledTimes(before);
		expect(f.runner).not.toHaveBeenCalled();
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
			const before = vi.mocked(admissions.prepareWorkAdmission).mock.calls
				.length;
			await expect(
				createKernelRuntimeClient(f.context).retryDelegation({
					workItemId: f.work.id,
				}),
			).rejects.toThrow(/changed after authorization/);
			expect(admissions.prepareWorkAdmission).toHaveBeenCalledTimes(before);
			expect(f.runner).not.toHaveBeenCalled();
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
				const before = vi.mocked(admissions.prepareWorkAdmission).mock.calls
					.length;
				await expect(
					createKernelRuntimeClient(f.context).retryDelegation({
						workItemId: f.work.id,
					}),
				).rejects.toThrow();
				expect(admissions.prepareWorkAdmission).toHaveBeenCalledTimes(before);
				expect(f.runner).not.toHaveBeenCalled();
			} finally {
				spy.mockRestore();
			}
		},
	);

	it("retains server recovery provenance on the next fresh Attempt without rewriting creation fields", async () => {
		const f = reusedWorkRecoveryFixture();
		const origin = structuredClone(f.work);
		await createKernelRuntimeClient(f.context).retryDelegation({
			workItemId: f.work.id,
		});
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
