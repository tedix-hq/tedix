/**
 * Drives `runKernelTurnWork` with stubbed deps. The default db is a chainable
 * thenable proxy registered as the Postgres core store, whose every `await`
 * resolves to `[{}]`; it never supplies an asserted value. Cases whose outcome
 * depends on stored rows (saved approval rules, prior workflow offers, the
 * converged plan parent) use a migrated Postgres fixture instead.
 */

import {
	migratedCoreFixture,
	seedCoreOrganizations,
	seedCoreTedi,
} from "../../../../test/core-postgres";
import {
	createApiPostgresFixture,
	postgresMockStore,
} from "../__tests__/api-postgres";
import type { BodyExecutionResult } from "@tedix/api-contract/schemas/body-execution";
import {
	modelCatalogConfig,
	modelCatalogEntry,
} from "@tedix/api-contract/test/model-catalog";
import type { HarnessSubjectTraceBundle } from "@tedix/api-contract/schemas/harness-trace-bundle";
import type { HomeRun } from "@tedix/api-contract/schemas/kernel-runs";
import type { KernelRuntimeEvent } from "@tedix/api-contract/schemas/kernel-runtime";
import { OwnProviderFailedError } from "@tedix/api-contract/schemas/model-fallback";
import { PLATFORM_DEFAULT_MODEL_REF } from "@tedix/api-contract/schemas/model-catalog";
import type { DbClient } from "@tedix/db/client";
import { withCoreStore } from "@tedix/db/core-store/scope";
import { kernelRuntimeRuns } from "@tedix/db/schema-pg/tables/kernel";
import { policyPacks } from "@tedix/db/schema-pg/tables/organizations";
import { osApprovalRules } from "@tedix/db/schema-pg/tables/os-apps";
import { callWorkersAi } from "@tedix/workers-ai/transport";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { KernelRouteDecision } from "./route-schema";

// Kernel inference goes through the traced AI SDK namespace, so intercept it
// (not "ai") and let each test configure `generateText` without network calls.
const mockGenerateText = vi.fn();
vi.mock("../../../lib/traced-ai", () => ({
	tracedAi: {
		generateText: (...args: unknown[]) => mockGenerateText(...args),
	},
}));
vi.mock(
	"../../../kernel/runtime-submission-bridge",
	async (importOriginal) => ({
		...(await importOriginal<
			typeof import("../../../kernel/runtime-submission-bridge")
		>()),
		claimKernelExecutionPolicy: vi.fn(async () => ({})),
	}),
);

afterEach(() => vi.restoreAllMocks());

const mockStore = postgresMockStore();

// The write planner is stubbed here, so these cases choose no planning model.
vi.mock("./llm", async (importOriginal) => ({
	...(await importOriginal<typeof import("./llm")>()),
	configuredKernelPlanningModel: async () => null,
}));
vi.mock("./organization-gateway-app", () => ({
	organizationGatewayApp: vi.fn(async () => "org-1-unified"),
}));

import { HomeAnswerIncompleteError } from "./route-stream-errors";
import { runKernelTurnWork } from "./turn-work";
import type {
	HomeTurnRuntimeEventInput,
	KernelTurnWorkDeps,
	KernelTurnWorkInput,
} from "./turn-work-contracts";

/**
 * Chainable db proxy: every await resolves `[{}]`, except SELECT chains, which
 * resolve `selectRows` in order (repeating the last). `updateSets` records each
 * `.set(...)` payload, its metadata evaluated in Postgres; every await waits
 * for the evaluations queued before it.
 */
function sequencedSelectDbProxy(
	selectRows: Array<Record<string, unknown>>,
	updateSets?: Array<Record<string, unknown>>,
): DbClient {
	let selectIndex = 0;
	let evaluated: Promise<unknown> = Promise.resolve();
	function chain(kind: "select" | "other"): unknown {
		const proxy: unknown = new Proxy(function noop() {}, {
			get(_target, prop) {
				if (prop === "then") {
					let value: unknown[] = [{}];
					if (kind === "select") {
						const row =
							selectRows[Math.min(selectIndex, selectRows.length - 1)];
						selectIndex += 1;
						value = row === undefined ? [] : [row];
					}
					return (
						resolve: (value: unknown[]) => void,
						reject: (error: unknown) => void,
					) => evaluated.then(() => resolve(value), reject);
				}
				if (prop === "select") {
					return () => chain("select");
				}
				if (prop === "set" && updateSets) {
					return (patch: Record<string, unknown>) => {
						const current =
							selectRows[
								Math.min(Math.max(selectIndex - 1, 0), selectRows.length - 1)
							];
						evaluated = evaluated.then(async () => {
							updateSets.push(
								await mockStore.evaluateKernelRunMetadataPatch(patch, current),
							);
						});
						return proxy;
					};
				}
				return proxy;
			},
			apply() {
				return proxy;
			},
		});
		return proxy;
	}
	return mockStore.register(chain("other") as DbClient);
}

/** Like `sequencedSelectDbProxy([{}])`, recording each run-row `metadata` patch. */
function capturingDbProxy(sink: Array<Record<string, unknown>>): DbClient {
	let evaluated: Promise<unknown> = Promise.resolve();
	const proxy: unknown = new Proxy(function noop() {}, {
		get(_target, prop) {
			if (prop === "then") {
				return (
					resolve: (value: unknown[]) => void,
					reject: (error: unknown) => void,
				) => evaluated.then(() => resolve([{}]), reject);
			}
			if (prop === "set") {
				return (patch: Record<string, unknown>) => {
					// Record run-row metadata patches only: skip status-only sets and the
					// crash-safe settle's `reservedOutcome` reserve-latch patch.
					const md = patch.metadata as Record<string, unknown> | undefined;
					if ("metadata" in patch && !(md && "reservedOutcome" in md)) {
						evaluated = evaluated.then(async () => {
							const next = await mockStore.evaluateKernelRunMetadataPatch(
								patch,
								{ metadata: sink.at(-1) },
							);
							sink.push(next.metadata as Record<string, unknown>);
						});
					}
					return proxy;
				};
			}
			return proxy;
		},
		apply() {
			return proxy;
		},
	});
	return mockStore.register(proxy as DbClient);
}

function toEvent(input: HomeTurnRuntimeEventInput): KernelRuntimeEvent {
	return {
		id: `event:${input.kind}`,
		organizationId: input.organizationId,
		kind: input.kind,
		conversationId: input.conversationId,
		runId: input.runId,
		messageId: input.messageId,
		payload: input.payload,
		runtime: { backend: "custom" },
		createdAt: input.createdAt ?? "2026-06-11T00:00:01.000Z",
	} as KernelRuntimeEvent;
}

/** insertKernelRuntimeEvent stub that records every event input. */
function recordingInsert(
	sink: HomeTurnRuntimeEventInput[],
): KernelTurnWorkDeps["insertKernelRuntimeEvent"] {
	return async (input) => {
		sink.push(input);
		return toEvent(input);
	};
}

const CANCELED_MARKER = "Turn canceled — no work was dispatched.";

function homeRun(
	id: string,
	delegatedTediId: string | null,
	childRunId: string | null,
	status: "completed" | "failed" = "completed",
): HomeRun {
	return {
		id,
		organizationId: "org-1",
		conversationId: "home:main",
		status,
		inputMessageId: `${id}:input`,
		outputMessageId: `${id}:out`,
		delegatedTediId,
		childRunId,
		runtime: { backend: "custom" as const, externalId: id, metadata: {} },
		startedAt: "2026-06-22T00:00:00.000Z",
		completedAt: "2026-06-22T00:00:10.000Z",
		createdAt: "2026-06-22T00:00:00.000Z",
		updatedAt: "2026-06-22T00:00:10.000Z",
		metadata: {},
		progress: { current: 1, detail: "", label: "completed", total: 1 },
	};
}

/** A completed branch of the converged `parent-plan`. */
function branch(childRunId: string, delegatedTediId: string, required = true) {
	return {
		childRunId,
		delegatedTediId,
		parentRunId: "parent-plan",
		required,
		status: "completed" as const,
	};
}

/** A wake turn raised by the inbox alarm for these delegated child runs. */
function wakeInput(childRunIds: string[]): KernelTurnWorkInput {
	return {
		...turnInput(),
		content: "[System: delegated tasks completed]",
		runtimeMetadata: {
			source: "kernel.inboxWakeAlarm",
			kernelInboxRunIds: childRunIds,
			subject: "home",
			delegation: "none",
			childRunId: null,
		},
	};
}

type KernelResult = Awaited<ReturnType<KernelTurnWorkDeps["kernel"]>>;

/** A kernel that routes to a delegation with the given dispatch decision. */
function delegationKernel(
	decision: Record<string, unknown>,
	extra: Record<string, unknown> = {},
	{
		approver,
		target = { id: "tedi-cto", label: "CTO" },
	}: {
		approver?: { tediId: string; label: string } | null;
		target?: { id: string; label: string };
	} = {},
): KernelTurnWorkDeps["kernel"] {
	return async () =>
		({
			route: route({
				routeKind: "delegate_tedi",
				targetTediId: "tedi-cto",
				targetTediLabel: "CTO",
			}),
			assistantContent:
				"On it — delegating to CTO now. I'll bring CTO's result back here when it's done.",
			evidence: null,
			delegation: {
				workOrder: {
					kind: "tedi.delegate",
					objective: "Review the roadmap.",
					outputContract: "Top 3 priorities.",
					status: "draft",
					toolGuidance: [],
					boundaries: [],
					sourceContent: "Delegate to CTO: review the roadmap.",
					targetTediId: target.id,
					targetTediLabel: target.label,
				},
				decision,
				...(approver === undefined ? {} : { approver }),
			},
			...extra,
		}) as unknown as KernelResult;
}

const autoDelegateKernel = () =>
	delegationKernel({ mode: "auto", canAutoDispatch: true, reason: "test" });

/** A kernel that answers in Home with `text`. */
function answerKernel(text = "All quiet."): KernelTurnWorkDeps["kernel"] {
	return async () => ({
		route: route({ routeKind: "answer_in_home", answer: text }),
		assistantContent: text,
		evidence: null,
	});
}

function route(overrides: Partial<KernelRouteDecision>): KernelRouteDecision {
	return {
		routeKind: "answer_in_home",
		rationale: "test",
		risk: "low",
		confidence: 0.9,
		effortClass: null,
		answer: null,
		targetTediId: null,
		targetTediLabel: null,
		toolIntent: null,
		workflowHint: null,
		clarifyingQuestion: null,
		evidenceExpectation: null,
		...overrides,
	};
}

function turnInput(): KernelTurnWorkInput {
	return {
		organizationId: "org-1",
		conversationId: "home:main",
		runId: "run-1",
		userMessageId: "msg-user-1",
		assistantMessageId: "msg-assistant-1",
		content: "what changed today?",
		descopeUserId: "user-1",
		createdAt: "2026-06-11T00:00:00.000Z",
		assistantAt: "2026-06-11T00:00:01.000Z",
		completedAt: "2026-06-11T00:00:02.000Z",
		approvalRequestId: null,
		delegationWorkOrder: null,
		homePlan: null,
		runRowMetadata: {},
		runtimeMetadata: {},
	};
}

/** Minimal stub deps; `kernel`/`writeProposalPlanner`/`onProgress` per test. */
function stubDeps(overrides: Partial<KernelTurnWorkDeps>): KernelTurnWorkDeps {
	return {
		db: sequencedSelectDbProxy([{}]),
		env: {} as CloudflareEnv,
		kernel: async () => null,
		writeProposalPlanner: async () => null,
		insertKernelRuntimeEvent: async (input) => toEvent(input),
		resolveKernelWriteAnchorTediId: async () => "tedi-anchor-1",
		homeToolWriteApprovalRequestId: async (runId) => `approval:${runId}`,
		homeRunProgress: ({ status }) => ({
			current: 1,
			detail: "",
			label: status ?? "completed",
			total: 1,
		}),
		kernelWriteCardContent: ({ approvalRequestId }) =>
			`card:${approvalRequestId}`,
		createDelegationWorkItem: async () => "work-item-default",
		predictAutoDelegationChildRunId: () => "tedi-cto:mcp:run-1_auto_tedi-cto",
		errorMessage: (value) =>
			value instanceof Error ? value.message : String(value),
		offsetIso: (baseIso) => baseIso,
		// Real wall-clock settle ~12.5s after the turn's createdAt placeholder
		// (00:00:00) — body-execution telemetry stamps endedAt/durationMs from
		// this, NOT the +2ms persist-first completedAt placeholder.
		nowIso: () => "2026-06-11T00:00:12.500Z",
		...overrides,
	};
}

const ensureHarnessVersion: NonNullable<
	KernelTurnWorkDeps["ensureKernelHarnessVersion"]
> = async (input) => ({
	bumped: true,
	version: {
		id: "khv_1",
		subjectKind: "kernel",
		subjectId: "kernel:org-1",
		tediId: null,
		orgId: "org-1",
		version: "1",
		runtimeKind: "kernel",
		components: { attention_router: input.routerVersion },
		parentVersionId: null,
		reason: "test",
		promotionStatus: "active",
		createdAt: input.createdAt,
	},
});

describe("runKernelTurnWork progress seam", () => {
	it("keeps a rejected Workers AI prompt out of replies, logs, traces, and conversation events", async () => {
		const marker = "SYNTHETIC_PRIVATE_PROMPT_7c92";
		const events: HomeTurnRuntimeEventInput[] = [];
		const traces: unknown[] = [];
		const writes: Array<Record<string, unknown>> = [];
		const fetchSpy = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValue(
				new Response("AiError: Invalid input", { status: 400 }),
			);
		const logs = ["log", "warn", "error"] as const;
		const spies = logs.map((method) =>
			vi.spyOn(console, method).mockImplementation(() => {}),
		);
		const deps = stubDeps({
			db: capturingDbProxy(writes),
			kernel: delegationKernel(
				{ mode: "auto", canAutoDispatch: true, reason: "test" },
				{
					route: {
						...route({ routeKind: "delegate_tedi", targetTediId: "tedi-cto" }),
						routerVersion: "router-test",
					},
				},
			),
			dispatchAutoDelegation: async () => {
				await callWorkersAi(
					{
						env: {
							AI_GATEWAY_ACCOUNT_ID: "account-test",
							AI_GATEWAY_LLM_ID: "gateway-test",
							CF_AI_GATEWAY_TOKEN: "test-token",
							CF_WORKERS_AI_TOKEN: "test-token",
						},
						authorize: async (input) => ({ attribution: input.attribution }),
					},
					"@cf/openai/gpt-oss-120b",
					{ messages: [{ role: "user", content: marker }] },
				);
				throw new Error("Expected provider rejection");
			},
			insertKernelRuntimeEvent: recordingInsert(events),
			ensureKernelHarnessVersion: ensureHarnessVersion,
			recordKernelTraceBundle: async (bundle) => {
				traces.push(bundle);
			},
			writeKernelTraceBundle: async (evidence) => {
				traces.push(evidence);
				return "r2://test/trace";
			},
		});
		const response = await runKernelTurnWork(deps, turnInput());
		expect(fetchSpy).toHaveBeenCalledOnce();
		expect(response.run.status).toBe("failed");
		expect(JSON.stringify(writes)).toContain("400");
		expect(events.length).toBeGreaterThan(0);
		expect(traces.length).toBeGreaterThan(0);
		for (const sink of [
			response,
			events,
			traces,
			writes,
			spies.flatMap((spy) => spy.mock.calls),
		]) {
			expect(JSON.stringify(sink)).not.toContain(marker);
		}
	});

	it("flushes streamed deltas before atomically settling the message and receipt", async () => {
		const timeline: string[] = [];
		const persistTurnSettlement = vi.fn<
			NonNullable<KernelTurnWorkDeps["persistTurnSettlement"]>
		>(async ({ events }) => {
			timeline.push("persist");
			return {
				assistantEvent: toEvent(events[0]),
				terminalEvent: toEvent(events[1]),
			};
		});
		const insertKernelRuntimeEvent = vi.fn(recordingInsert([]));
		const input = turnInput();
		const deps = stubDeps({
			kernel: async (args) => {
				args.onProgress?.({ stage: "Writing", answerDelta: "All " });
				args.onProgress?.({ stage: "Writing", answerDelta: "quiet." });
				return answerKernel()(args);
			},
			onProgress: (progress) => {
				if (progress.answerDelta)
					timeline.push(`delta:${progress.answerDelta}`);
			},
			flushStreamedProgress: () => timeline.push("flush"),
			nowIso: () => {
				timeline.push("settle clock");
				return "2026-06-11T00:00:12.500Z";
			},
			offsetIso: (baseIso, offsetMs) =>
				new Date(Date.parse(baseIso) + offsetMs).toISOString(),
			persistTurnSettlement,
			insertKernelRuntimeEvent,
		});
		const result = await runKernelTurnWork(deps, input);
		expect(timeline).toEqual([
			"delta:All ",
			"delta:quiet.",
			"flush",
			"settle clock",
			"persist",
		]);
		expect(insertKernelRuntimeEvent).not.toHaveBeenCalled();
		const [{ run, events }] = persistTurnSettlement.mock.calls[0];
		expect(run).toMatchObject({
			fromStatus: "running",
			patch: { status: "completed" },
		});
		expect(events.map((event) => event.kind)).toEqual([
			"message.completed",
			"run.completed",
		]);
		// Persisted order: trailing deltas < message.completed < receipt.
		const [message, receipt] = events;
		expect(Date.parse(message.createdAt ?? "")).toBeGreaterThan(
			Date.parse(input.completedAt),
		);
		expect(Date.parse(receipt.createdAt ?? "")).toBeGreaterThan(
			Date.parse(message.createdAt ?? ""),
		);
		expect(result.assistantMessage).toMatchObject({
			createdAt: message.createdAt,
			content: "All quiet.",
		});
	});

	it("a throwing flush hook never affects the turn", async () => {
		const deps = stubDeps({
			kernel: answerKernel("All quiet."),
			flushStreamedProgress: () => {
				throw new Error("sink broke");
			},
		});
		const result = await runKernelTurnWork(deps, turnInput());
		expect(result.assistantMessage.content).toBe("All quiet.");
	});

	it("parks a needs_approval delegation as an actionable approval run", async () => {
		const events: HomeTurnRuntimeEventInput[] = [];
		const deps = stubDeps({
			kernel: delegationKernel({
				mode: "needs_approval",
				canAutoDispatch: false,
				reason: "target not active",
			}),
			insertKernelRuntimeEvent: recordingInsert(events),
		});

		const result = await runKernelTurnWork(deps, turnInput());

		expect(result.run.status).toBe("requires_approval");
		expect(result.run.completedAt).toBeNull();
		expect(events.map((event) => event.kind)).not.toContain("run.completed");
		expect(
			events.find((event) => event.kind === "approval.requested")?.payload,
		).toMatchObject({
			status: "requires_approval",
			// The parent run is the approval; callers answer it by this id.
			approvalRequestId: `home-delegation:${result.run.id}`,
		});
		// No policy pack: the default 24-hour review window is stamped.
		expect(result.run.metadata?.homeDelegation).toMatchObject({
			expiresAt: "2026-06-12T00:00:12.500Z",
		});
	});

	it("queues a capacity-deferred delegation with no approval card", async () => {
		const events: HomeTurnRuntimeEventInput[] = [];
		const deps = stubDeps({
			kernel: delegationKernel({
				mode: "deferred",
				canAutoDispatch: false,
				reason: "capacity: target is already running 2 of its 2 runs",
			}),
			insertKernelRuntimeEvent: recordingInsert(events),
		});

		const result = await runKernelTurnWork(deps, turnInput());

		expect(result.run).toMatchObject({ status: "queued", completedAt: null });
		expect(events.map((event) => event.kind)).not.toContain(
			"approval.requested",
		);
		expect(
			events.find((event) => event.kind === "run.completed")?.payload,
		).toMatchObject({ status: "queued" });
	});

	it("waits for a tedi choice only on an undispatched delegate route", async () => {
		const settle = (routeKind: KernelRouteDecision["routeKind"]) =>
			runKernelTurnWork(
				stubDeps({
					kernel: async () =>
						({
							route: route({ routeKind }),
							assistantContent: "Which tedi should take this?",
							evidence: null,
						}) as unknown as KernelResult,
				}),
				turnInput(),
			);

		const delegate = await settle("delegate_tedi");
		const question = await settle("ask_human");

		expect(delegate.status).toBe("needs_delegation");
		expect(question.run.status).toBe("completed");
	});

	it("observe-only suppresses streamed success prose and every write-proposal effect", async () => {
		const deltas: string[] = [];
		const writeProposalPlanner = vi.fn(async () => ({
			appSlug: "gmail",
			toolName: "send_email",
			args: { to: "customer@example.com" },
			reasoning: "requested",
			riskTier: "high" as const,
		}));
		const deps = stubDeps({
			kernel: async (args) => {
				args.onProgress?.({ stage: "Answering", answerDelta: "Email sent." });
				return {
					route: route({
						routeKind: "propose_tool_write",
						toolIntent: {
							appSlug: "gmail",
							capability: "gmail.send",
							connectionStatus: "connected",
						},
					}),
					assistantContent: "Email sent.",
					evidence: null,
				};
			},
			writeProposalPlanner,
			onProgress: (progress) => {
				if (progress.answerDelta) deltas.push(progress.answerDelta);
			},
		});
		const result = await runKernelTurnWork(deps, {
			...turnInput(),
			executionPolicy: "observe_only",
		});

		expect(deltas).toEqual([]);
		expect(writeProposalPlanner).not.toHaveBeenCalled();
		expect(result.run.status).toBe("completed");
		expect(result.run.metadata).toMatchObject({
			kernelRoute: null,
			kernelObservation: {
				selectedRoute: { routeKind: "propose_tool_write" },
				outcome: "effects_suppressed",
			},
		});
		expect(result.assistantMessage.content).not.toContain("Email sent");
	});

	it("persists safe canonical lookup diagnostics and carries trusted gateway and caller scope", async () => {
		const lookup = {
			capability: "work_items.create",
			tool: "work.create_work_items",
			outcome: "unauthorized",
		} as const;
		const planner = vi.fn(
			async (
				args: Parameters<KernelTurnWorkDeps["writeProposalPlanner"]>[0],
			) => {
				args.onDecline?.({
					stage: "canonical_unavailable",
					canonicalLookup: lookup,
				});
				return null;
			},
		);
		const input = turnInput();
		const result = await runKernelTurnWork(
			stubDeps({
				kernel: async () => ({
					route: route({
						routeKind: "propose_tool_write",
						toolIntent: {
							appSlug: "member-gateway",
							capability: "work_items.create",
							connectionStatus: "connected",
						},
					}),
					workWriteGateway: "member-gateway",
					assistantContent: "Preparing.",
					evidence: null,
				}),
				writeProposalPlanner: planner,
			}),
			input,
		);
		expect(planner.mock.calls[0]?.[0]).toMatchObject({
			organizationId: input.organizationId,
			actingUserId: input.descopeUserId,
			workWriteGateway: "member-gateway",
		});
		expect(result.run.metadata).toMatchObject({
			kernelWriteProposalDeclined: {
				stage: "canonical_unavailable",
				canonicalLookup: lookup,
			},
		});
		expect(JSON.stringify(result.run.metadata)).not.toContain("Authorization");
		expect(result.status).toBe("completed");
	});

	it("plans a write with no named app on the organization's gateway", async () => {
		const planned: Array<Record<string, unknown>> = [];
		await runKernelTurnWork(
			stubDeps({
				kernel: async () => ({
					route: route({
						routeKind: "propose_tool_write",
						toolIntent: {
							appSlug: null,
							capability: null,
							connectionStatus: "unknown",
						},
					}),
					assistantContent: "Archive it.",
					evidence: null,
				}),
				writeProposalPlanner: async (args) => {
					planned.push(args as unknown as Record<string, unknown>);
					return null;
				},
			}),
			{ ...turnInput(), content: "Archive the sheet output output-1" },
		);
		expect(planned[0]).toMatchObject({
			route: { toolIntent: { appSlug: "org-1-unified", capability: null } },
		});
	});

	it("a throwing write planner records the decline and never parks an approval", async () => {
		const anchor = vi.fn(async () => "anchor");
		const result = await runKernelTurnWork(
			stubDeps({
				kernel: async () => ({
					route: route({ routeKind: "propose_tool_write" }),
					assistantContent: "Write recommendation.",
					evidence: null,
				}),
				writeProposalPlanner: async () => {
					throw new Error("planner unavailable");
				},
				resolveKernelWriteAnchorTediId: anchor,
			}),
			turnInput(),
		);
		expect(anchor).not.toHaveBeenCalled();
		expect(result.run.status).toBe("completed");
		expect(result.run.metadata).toMatchObject({
			kernelWriteProposalDeclined: {
				stage: "error",
				detail: "planner unavailable",
			},
		});
	});

	it("stamps the route's harness version on the run, both transcript events and the trace bundle", async () => {
		const runMetadata: Array<Record<string, unknown>> = [];
		const events: HomeTurnRuntimeEventInput[] = [];
		const traceBundles: HarnessSubjectTraceBundle[] = [];
		const ensureKernelHarnessVersion = vi.fn(ensureHarnessVersion);
		const deps = stubDeps({
			kernel: async () => ({
				route: {
					...route({ routeKind: "answer_in_home", answer: "stamped." }),
					routerVersion: "abc123def456",
				} as KernelRouteDecision,
				assistantContent: "stamped.",
				evidence: null,
				traceInput: {
					provider: "azure.chat",
					model: "gpt-5.6-luna",
					systemPrompt: "kernel system prompt",
					userPrompt: "assembled user prompt",
					requestShape: "prompt",
					truncated: false,
					mediaOmitted: false,
					messages: [{ role: "user", content: "assembled user prompt" }],
				},
			}),
			db: capturingDbProxy(runMetadata),
			insertKernelRuntimeEvent: recordingInsert(events),
			recordKernelTraceBundle: async (bundle) => {
				traceBundles.push(bundle);
			},
			writeKernelTraceBundle: async () => "r2://test/kernel/run-1/",
			ensureKernelHarnessVersion,
		});
		await runKernelTurnWork(deps, turnInput());
		expect(ensureKernelHarnessVersion).toHaveBeenCalledExactlyOnceWith({
			organizationId: "org-1",
			routerVersion: "abc123def456",
			createdAt: "2026-06-11T00:00:00.000Z",
		});
		const stamp = {
			routerVersion: "abc123def456",
			harnessVersionId: "khv_1",
			harnessSubjectKind: "kernel",
			harnessSubjectId: "kernel:org-1",
		};
		expect(runMetadata).toHaveLength(1);
		expect(runMetadata[0]).toMatchObject({
			...stamp,
			kernelRoute: { routerVersion: "abc123def456" },
			// Latency runs from createdAt to the injected wall-clock settle, not
			// the 2ms gap between the persist-first placeholders.
			bodyExecutionResult: {
				status: "completed",
				harnessVersionId: "khv_1",
				traceBundleId: "run-1:bundle",
				durationMs: 12_500,
			},
		});
		for (const event of events)
			expect(event.runtimeMetadata).toMatchObject(stamp);
		expect(traceBundles).toEqual([
			expect.objectContaining({
				id: "run-1:bundle",
				harnessVersionId: "khv_1",
				eventIds: ["event:message.completed", "event:run.completed"],
				bundleUri: "r2://test/kernel/run-1/",
				outcome: "success",
			}),
		]);
	});

	it.each([
		{
			name: "no route",
			kernel: async () => null,
			retryNotice:
				"The configured model did not produce a valid route decision. Your message is saved; I’ll retry it automatically in 20 seconds.",
			failureNotice: "retried it automatically once",
		},
		{
			name: "an answer that hits the output limit",
			kernel: async () => {
				throw new HomeAnswerIncompleteError("length");
			},
			retryNotice:
				"I stopped before finishing. Your message is saved; I’ll try again automatically in 20 seconds.",
			failureNotice: "I stopped before finishing. Try again?",
		},
		{
			name: "an own key at its rate limit",
			kernel: async () => {
				throw new OwnProviderFailedError("openai/x", "rate_limited", null);
			},
			retryNotice:
				"OpenAI reached the rate limit on your organization's key. Your message is saved; I’ll try again automatically in 20 seconds.",
			failureNotice: "Wait a minute, then send your message again.",
		},
	])(
		"retries once for $name, then offers a manual retry",
		async ({ kernel, retryNotice, failureNotice }) => {
			const input = turnInput();
			const attempts = [
				{ model: "primary", outcome: "invalid" as const, ms: 5 },
			];
			const writes: Array<Record<string, unknown>> = [];
			const events: HomeTurnRuntimeEventInput[] = [];
			const scheduleRouteRedrive = vi.fn(async () => {});
			vi.spyOn(console, "warn").mockImplementation(() => {});
			const deps = stubDeps({
				db: capturingDbProxy(writes),
				insertKernelRuntimeEvent: recordingInsert(events),
				scheduleRouteRedrive,
				kernel: vi
					.fn<KernelTurnWorkDeps["kernel"]>(kernel)
					.mockImplementationOnce(async (args) => {
						args.onRouteAttempts?.(attempts);
						return kernel();
					}),
			});
			const queued = await runKernelTurnWork(deps, input);
			expect(queued.run).toMatchObject({
				status: "queued",
				completedAt: null,
				metadata: {
					routeRetryAt: "2026-06-11T00:00:32.500Z",
					routeAttempts: attempts,
					kernelTurnTimings: { routeAttempts: attempts },
				},
			});
			expect(queued.assistantMessage.content).toBe(retryNotice);
			expect(scheduleRouteRedrive).toHaveBeenCalledWith(input);
			expect(writes[0]).not.toHaveProperty("routerVersion");
			const message = events.find(
				(event) => event.kind === "message.completed",
			);
			expect(message).toBeDefined();
			expect(message?.runtimeMetadata).not.toHaveProperty("routerVersion");
			expect(message?.payload).not.toHaveProperty("tokensUsed");

			const result = await runKernelTurnWork(deps, {
				...input,
				runRowMetadata: { routeRetryCount: 1, routeAttempts: attempts },
			});
			expect(result.run.status).toBe("failed");
			expect(result.assistantMessage.content).toContain(failureNotice);
			// The OS offers "Try again" for exactly this shape.
			expect(result.run.metadata).toMatchObject({
				kernelRoute: null,
				routeFailure: { retryable: false },
				routeAttempts: attempts,
				bodyExecutionResult: { error: { kind: "model", retryable: true } },
			});
			expect(scheduleRouteRedrive).toHaveBeenCalledOnce();
		},
	);

	it("names a rejected own key at once and does not retry it", async () => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		const scheduleRouteRedrive = vi.fn(async () => {});
		const failed = new OwnProviderFailedError("anthropic/x", "key_rejected", 0);
		const result = await runKernelTurnWork(
			stubDeps({
				scheduleRouteRedrive,
				kernel: async () => {
					throw new Error("route failed", { cause: failed });
				},
			}),
			turnInput(),
		);
		expect(result.status).toBe("failed");
		expect(result.assistantMessage.content).toBe(failed.message);
		expect(scheduleRouteRedrive).not.toHaveBeenCalled();
	});

	const EU_FIX =
		"An administrator must add REGIONAL_MODEL_KEY for a verified EU provider. No model request was sent.";
	it.each([
		{
			code: "entitlement_inactive",
			detail: "",
			content: "plan is not active, so AI is paused. (entitlement_inactive)",
			error: "Billing policy denied inference (entitlement_inactive)",
		},
		// EU residency shows the administrator what to fix.
		{
			code: "eu_provider_credential_required",
			detail: ` — EU_PROVIDER_CREDENTIAL_REQUIRED: ${EU_FIX}`,
			content: EU_FIX,
			error: EU_FIX,
		},
	])(
		"a $code billing-policy denial settles failed with its own notice — never the provider-outage message",
		async ({ code, detail, content, error }) => {
			const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
			const capturedEvents: HomeTurnRuntimeEventInput[] = [];
			const scheduleRouteRedrive = vi.fn(async () => {});
			const deps = stubDeps({
				scheduleRouteRedrive,
				kernel: async () => {
					// The canonical deterministic-denial marker reserveKernelBilling
					// throws (rethrown by the route planner instead of folded into null).
					throw new Error(
						`Inference blocked by billing policy: ${code}${detail}`,
					);
				},
				insertKernelRuntimeEvent: recordingInsert(capturedEvents),
			});
			const result = await runKernelTurnWork(deps, turnInput());
			// The turn still settles failed — but as a policy denial, not an outage.
			expect(result.status).toBe("failed");
			expect(scheduleRouteRedrive).not.toHaveBeenCalled();
			expect(result.assistantMessage.content).toContain(content);
			const terminal = capturedEvents.find((e) => e.kind === "run.failed");
			expect(terminal?.payload?.error).toBe(error);
			expect(warnSpy).toHaveBeenCalledWith({
				component: "kernel.turn_work",
				event: "billing_policy_denied",
				code,
			});
		},
	);

	it("a NON-billing kernel throw still settles with the provider-outage message (fail-soft unchanged)", async () => {
		const privateText = "private-provider-request-7919";
		const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
		const deps = stubDeps({
			kernel: async () => {
				throw new Error(`Azure 500 for ${privateText}`);
			},
		});
		const result = await runKernelTurnWork(deps, {
			...turnInput(),
			conversationId: privateText,
			content: privateText,
		});
		expect(result.status).toBe("failed");
		expect(result.assistantMessage.content).toContain(
			"configured model did not produce a valid route decision",
		);
		expect(warnSpy).toHaveBeenCalledWith({
			component: "kernel.turn_work",
			event: "kernel_planner_failed",
			organizationId: "org-1",
			runId: "run-1",
			error: { type: "Error" },
		});
		expect(JSON.stringify(warnSpy.mock.calls)).not.toContain(privateText);
	});
});

describe("runKernelTurnWork usage invariant", () => {
	it.each([
		{ inputTokens: 1200, outputTokens: 300, tokensUsed: 1500 },
		// Provider returned no counts: never fabricate a zero.
		{ inputTokens: null, outputTokens: null, tokensUsed: undefined },
	])(
		"stamps tokensUsed $tokensUsed on both transcript events",
		async ({ inputTokens, outputTokens, tokensUsed }) => {
			const events: HomeTurnRuntimeEventInput[] = [];
			const deps = stubDeps({
				kernel: async () => ({
					route: route({ routeKind: "answer_in_home", answer: "Tokens." }),
					assistantContent: "Tokens.",
					evidence: null,
					routeUsage: {
						provider: "azure",
						model: "gpt-4o",
						inputTokens,
						outputTokens,
						cacheReadTokens: null,
						cacheWriteTokens: null,
					},
				}),
				insertKernelRuntimeEvent: recordingInsert(events),
			});
			await runKernelTurnWork(deps, turnInput());
			expect(events).toHaveLength(2);
			for (const event of events)
				expect(event.payload?.tokensUsed).toBe(tokensUsed);
		},
	);
});

describe("runKernelTurnWork trusted-write tier (auto-resolve wiring)", () => {
	type AutoResolveCall = Parameters<
		NonNullable<KernelTurnWorkDeps["autoResolveKernelWrite"]>
	>[0];

	/** Drives a write turn and records only whether it reached auto-resolve
	 * (resolve, audit and execute are covered in kernel-runtime.test.ts). */
	async function driveWrite(opts: {
		riskTier: "low" | "medium" | "high";
		governancePolicy?: KernelTurnWorkInput["governancePolicy"];
		sessionWriteAllowlist?: string[];
		standingTool?: string;
	}) {
		const calls: AutoResolveCall[] = [];
		// Real migrated SQL: the approval row is created by the turn itself and
		// the saved rule is read through the production policy query.
		const fixture = await createApiPostgresFixture();
		await seedCoreOrganizations(fixture.db, "org-1");
		await seedCoreTedi(fixture.db, "org-1", "tedi-anchor-1");
		if (opts.standingTool)
			await fixture.seed(osApprovalRules, [
				{
					id: "standing-rule",
					organizationId: "org-1",
					subject: "runtime",
					actionKind: "home.tool_write",
					toolSlug: opts.standingTool,
					verb: "create",
					decision: "approve",
					enabled: true,
					createdByKind: "user",
					createdById: "user-1",
				},
			]);
		const deps = stubDeps({
			db: fixture.db,
			kernel: async () => ({
				route: route({
					routeKind: "propose_tool_write",
					toolIntent: {
						appSlug: "globex",
						capability: "globex.invoices.create",
						connectionStatus: "connected",
					},
				}),
				assistantContent: "This would be a write.",
				evidence: null,
			}),
			writeProposalPlanner: async () => ({
				appSlug: "globex-tedix",
				toolName: "create_invoice",
				args: { amount: 100 },
				reasoning: "operator asked",
				riskTier: opts.riskTier,
			}),
			autoResolveKernelWrite: async (input) => {
				calls.push(input);
				return { executed: true, finalStatus: "completed" };
			},
		});
		const result = await runKernelTurnWork(deps, {
			...turnInput(),
			governancePolicy: opts.governancePolicy ?? null,
			sessionWriteAllowlist: opts.sessionWriteAllowlist ?? null,
		});
		return { calls, result };
	}

	const TRUSTED = {
		writeTier: { trustedTools: ["globex-tedix:create_invoice"] },
	} as const;
	const RULE = "globex-tedix.create_invoice";

	it.each([
		{
			name: "a saved exact tool rule without another decision card",
			opts: { riskTier: "low", standingTool: RULE },
			decision: { reason: "auto-approved by rule standing-rule" },
			content: undefined,
		},
		{
			name: "a low-risk policy-trusted write (source=policy)",
			opts: { riskTier: "low", governancePolicy: TRUSTED },
			decision: { autoResolve: true, source: "policy" },
			content:
				"Authorized by tenant policy: executing `create_invoice` on globex-tedix.",
		},
		{
			name: "a session pre-authorized write (source=session)",
			opts: {
				riskTier: "low",
				sessionWriteAllowlist: ["globex-tedix:create_invoice"],
			},
			decision: { source: "session" },
			content:
				"Authorized for this conversation: executing `create_invoice` on globex-tedix.",
		},
	] satisfies Array<{
		name: string;
		opts: Parameters<typeof driveWrite>[0];
		decision: Record<string, unknown>;
		content: string | undefined;
	}>)("auto-resolves $name", async ({ opts, decision, content }) => {
		const { calls, result } = await driveWrite(opts);
		expect(calls).toHaveLength(1);
		expect(calls[0]).toMatchObject({
			approvalRequestId: "approval:run-1",
			runId: "run-1",
			decision,
		});
		expect(result.status).toBe("completed");
		expect(result.assistantMessage.content).not.toBe("card:approval:run-1");
		if (content) expect(result.assistantMessage.content).toBe(content);
	});
	it.each([
		{
			name: "medium risk with the exact saved rule",
			riskTier: "medium",
			standingTool: RULE,
		},
		{
			name: "high risk with the exact saved rule",
			riskTier: "high",
			standingTool: RULE,
		},
		{
			name: "a saved rule after the tenant switched low-risk auto-approval off",
			riskTier: "low",
			standingTool: RULE,
			governancePolicy: {
				writeTier: { ...TRUSTED.writeTier, autoApproveLowRisk: false },
			},
		},
		{
			name: "high risk on a policy-trusted tool",
			riskTier: "high",
			governancePolicy: TRUSTED,
		},
		{
			name: "a tool outside the session allowlist",
			riskTier: "low",
			sessionWriteAllowlist: ["globex-tedix:other_tool"],
		},
	] satisfies Array<Parameters<typeof driveWrite>[0] & { name: string }>)(
		"keeps $name with a person",
		async (opts) => {
			const { calls, result } = await driveWrite(opts);
			expect(calls).toHaveLength(0);
			expect(result.status).toBe("requires_approval");
		},
	);
});

// ─── Workflow confirm → dispatch intercept ───────────────────────────────────

/** Real migrated SQL holding this conversation's run rows. */
async function dbWithPriorRuns(
	runs: Array<{
		id: string;
		status: string;
		metadata: Record<string, unknown>;
		organizationId?: string;
	}>,
): Promise<DbClient> {
	const fixture = await createApiPostgresFixture();
	await seedCoreOrganizations(fixture.db, "org-1", "org-2");
	await fixture.seed(
		kernelRuntimeRuns,
		runs.map((run, index) => ({
			organizationId: "org-1",
			conversationId: "home:main",
			createdAt: `2026-06-10T00:00:0${runs.length - index}.000Z`,
			...run,
		})),
	);
	return fixture.db;
}

const PENDING_PRIOR_RUNS = [
	{ id: "run-1", status: "running", metadata: {} }, // current run (excluded)
	{
		id: "run-prev",
		status: "completed",
		metadata: {
			kernelRoute: {
				routeKind: "run_workflow",
				workflowHint: "customer-onboarding",
			},
		},
	},
];

/** The turn the Start button on the workflow offer sends. */
function affirmativeInput(): KernelTurnWorkInput {
	return {
		...turnInput(),
		content: "Start the customer-onboarding workflow",
		startOfferedWorkflow: "customer-onboarding",
	};
}

describe("runKernelTurnWork workflow confirm → dispatch intercept", () => {
	it("observe-only never confirms a prior workflow and records no actionable route", async () => {
		const dispatchWorkflowConfirm = vi.fn();
		const kernel = vi.fn(async () => ({
			route: route({
				routeKind: "run_workflow",
				workflowHint: "customer-onboarding",
			}),
			assistantContent: "Workflow started.",
			evidence: null,
		}));
		const result = await runKernelTurnWork(
			stubDeps({
				db: await dbWithPriorRuns(PENDING_PRIOR_RUNS),
				kernel,
				dispatchWorkflowConfirm,
			}),
			{ ...affirmativeInput(), executionPolicy: "observe_only" },
		);

		expect(dispatchWorkflowConfirm).not.toHaveBeenCalled();
		expect(result.run.metadata?.kernelObservation).toMatchObject({
			selectedRoute: { routeKind: "run_workflow" },
		});
	});
	it("Start button + pending run_workflow hint → dispatches and skips the LLM (kernel never called)", async () => {
		const kernel = vi.fn(async () => null);
		const dispatchWorkflowConfirm = vi.fn(async () => ({
			workflowRunId: "wf-run-9",
			workflowTediId: "tedi-acme",
			status: "dispatched" as const,
		}));
		const deps = stubDeps({
			db: await dbWithPriorRuns(PENDING_PRIOR_RUNS),
			kernel,
			dispatchWorkflowConfirm,
		});

		const result = await runKernelTurnWork(deps, affirmativeInput());

		expect(kernel).not.toHaveBeenCalled();
		expect(dispatchWorkflowConfirm).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				organizationId: "org-1",
				workflowSlug: "customer-onboarding",
			}),
		);
		expect(result.run.status).toBe("completed");
		expect(result.assistantMessage.content).toContain("wf-run-9");
		expect(result.assistantMessage.content).toContain("customer-onboarding");
		expect(result.run.metadata).toMatchObject({
			kernelWorkflowConfirm: {
				workflowRunId: "wf-run-9",
				workflowTediId: "tedi-acme",
			},
		});
	});

	it("dispatcher throwing → caught, surfaced as a failed reply (never bubbles)", async () => {
		const privateText = "private-workflow-provider-7919";
		const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
		const deps = stubDeps({
			db: await dbWithPriorRuns(PENDING_PRIOR_RUNS),
			dispatchWorkflowConfirm: async () => {
				throw new Error(`binding blew up for ${privateText}`);
			},
		});
		const result = await runKernelTurnWork(deps, affirmativeInput());
		expect(result.run.status).toBe("failed");
		expect(result.run.metadata).toMatchObject({
			kernelWorkflowConfirm: { status: "failed", workflowRunId: null },
		});
		expect(result.assistantMessage.content).toContain("binding blew up");
		expect(warnSpy).toHaveBeenCalledWith({
			component: "kernel.turn_work",
			event: "workflow_confirm_dispatch_failed",
			error: { type: "Error" },
		});
		expect(JSON.stringify(warnSpy.mock.calls)).not.toContain(privateText);
	});

	it.each([
		// Only the Start button carries `startOfferedWorkflow`; text never does.
		{
			name: "a typed yes",
			priorRuns: PENDING_PRIOR_RUNS,
			input: { ...turnInput(), content: "yes go ahead" },
		},
		{
			name: "the Start button with an offer in another organization only",
			priorRuns: [
				PENDING_PRIOR_RUNS[0],
				{ ...PENDING_PRIOR_RUNS[1], organizationId: "org-2" },
			],
			input: affirmativeInput(),
		},
	])(
		"$name never starts a workflow: normal kernel planning runs",
		async ({ priorRuns, input }) => {
			const dispatchWorkflowConfirm = vi.fn();
			const deps = stubDeps({
				db: await dbWithPriorRuns(priorRuns),
				kernel: answerKernel("ok"),
				dispatchWorkflowConfirm,
			});
			const result = await runKernelTurnWork(deps, input);
			expect(dispatchWorkflowConfirm).not.toHaveBeenCalled();
			expect(result.assistantMessage.content).toBe("ok");
		},
	);
});

describe("runKernelTurnWork inbox-wake reconciliation", () => {
	it("observe-only skips inbox reconciliation and routes only the observation", async () => {
		const reconcileInboxWakeRuns = vi.fn();
		const kernel = vi.fn(answerKernel());
		await runKernelTurnWork(stubDeps({ kernel, reconcileInboxWakeRuns }), {
			...wakeInput(["child-1"]),
			executionPolicy: "observe_only",
		});
		expect(reconcileInboxWakeRuns).not.toHaveBeenCalled();
		expect(kernel).toHaveBeenCalledTimes(1);
	});

	it.each([
		{
			name: "an empty wake",
			childIds: [] as string[],
			directCompletionIds: [] as string[],
		},
		{
			name: "a previously delivered child",
			childIds: ["child-run-1"],
			directCompletionIds: [],
		},
		{
			name: "a child with a canonical completion event",
			childIds: ["child-run-1"],
			directCompletionIds: ["child-run-1"],
		},
	])(
		"acknowledges $name without planning or delivering a message",
		async ({ childIds, directCompletionIds }) => {
			const events: HomeTurnRuntimeEventInput[] = [];
			const reconcileInboxWakeRuns = vi.fn(async () => ({
				runs: childIds.map((id) => homeRun("p1", "cto", id)),
				freshlySettledChildRunIds: new Set(directCompletionIds),
				canonicalDirectCompletionChildRunIds: new Set(directCompletionIds),
			}));
			const kernel = vi.fn();
			vi.spyOn(console, "warn").mockImplementation(() => {});
			const result = await runKernelTurnWork(
				stubDeps({
					reconcileInboxWakeRuns,
					kernel,
					insertKernelRuntimeEvent: recordingInsert(events),
				}),
				wakeInput(childIds),
			);
			expect(reconcileInboxWakeRuns).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({
					organizationId: "org-1",
					childRunIds: childIds,
				}),
			);
			expect(kernel).not.toHaveBeenCalled();
			expect(events.map((event) => event.kind)).toEqual(["run.completed"]);
			expect(result.run.status).toBe("completed");
			expect(result.assistantMessage.content).toBe("");
		},
	);
});

// ─── Delegation synthesis ─────────────────────────────────────────────────────

describe("runKernelTurnWork inbox-wake synthesis", () => {
	afterEach(() => mockGenerateText.mockReset());

	const freshChild = {
		runs: [homeRun("p1", "cto", "child-run-1")],
		freshlySettledChildRunIds: new Set(["child-run-1"]),
	};

	// The serving worker needs a published catalog and provider wiring.
	// `generateText` is mocked, so selecting the model makes no network call.
	// The catalog is read through the request's core store scope.
	async function synthEnabledEnvWithModel(): Promise<CloudflareEnv> {
		const core = await migratedCoreFixture();
		await core.pg.insert(policyPacks).values({
			id: "registry",
			name: "Registry",
			slug: "model-catalog",
			scope: "system",
			target: "shared",
			status: "active",
			version: 1,
			publishedAt: "2026-01-01T00:00:00Z",
			publishedBy: "operator",
			definition: {
				modelCatalog: modelCatalogConfig([
					modelCatalogEntry("cloudflare/auto"),
					modelCatalogEntry("azure-openai/gpt-test"),
					modelCatalogEntry(PLATFORM_DEFAULT_MODEL_REF),
				]),
			},
		});
		return {
			CORE_STORE: "postgres",
			CORE_DATABASE_URL: core.url,
			AZURE_OPENAI_BASE_URL: "https://test.openai.azure.com",
			AZURE_CHAT_DEPLOYMENT: "gpt-test",
			AI_GATEWAY_ACCOUNT_ID: "account",
			AI_GATEWAY_LLM_ID: "gateway",
			CF_AI_GATEWAY_TOKEN: "token",
		} as unknown as CloudflareEnv;
	}

	/** Runs the turn inside the env's core store scope, as the serving worker does. */
	function runInCoreScope(
		deps: KernelTurnWorkDeps,
		input: KernelTurnWorkInput,
	) {
		return withCoreStore(deps.env, () => runKernelTurnWork(deps, input));
	}

	it("persists one parent-scoped convergence message with evidence when no model is configured", async () => {
		const events: HomeTurnRuntimeEventInput[] = [];
		const deps = stubDeps({
			reconcileInboxWakeRuns: async () => ({
				runs: [homeRun("parent-plan", null, null)],
				freshlySettledChildRunIds: new Set(["child-cto", "child-security"]),
				synthesisBranches: [
					branch("child-cto", "cto", true),
					branch("child-security", "security", false),
				],
			}),
			readChildRunFullResult: async ({ runId }) => `Evidence for ${runId}`,
			insertKernelRuntimeEvent: recordingInsert(events),
		});

		const result = await runKernelTurnWork(deps, wakeInput(["child-security"]));

		expect(result.assistantMessage.content).toContain(
			"Update from delegated work: 2 tasks completed.",
		);
		expect(result.assistantMessage.content).toContain("Evidence for child-cto");
		expect(result.assistantMessage.content).toContain(
			"Evidence for child-security",
		);
		const convergence = events.find(
			(event) => event.payload?.metadata?.homePlanConvergence === true,
		);
		expect(convergence?.runId).toBe("parent-plan");
		expect(convergence?.messageId).toBe(
			"parent-plan:plan-convergence:assistant",
		);
		expect(convergence?.id).toContain("parent-plan:plan-convergence");
	});

	it("completes with the count-only notice when the transcript read throws", async () => {
		const deps = stubDeps({
			reconcileInboxWakeRuns: async () => freshChild,
			readChildRunFullResult: async () => {
				throw new Error("db exploded");
			},
		});
		const result = await runKernelTurnWork(deps, wakeInput(["child-run-1"]));
		expect(result.run.status).toBe("completed");
		expect(result.assistantMessage.content).toBe(
			"Update from delegated work: 1 task completed.",
		);
	});

	it("synthesizes only the fresh completed child and counts failed children separately", async () => {
		mockGenerateText.mockResolvedValue({
			text: "interpreted fresh-only answer",
		});
		const readChildRunFullResult = vi.fn(async () => "fresh transcript");
		const deps = stubDeps({
			env: await synthEnabledEnvWithModel(),
			reconcileInboxWakeRuns: async () => ({
				runs: [
					homeRun("p1", "cto", "child-run-already"), // already delivered
					homeRun("p2", "cfo", "child-run-fresh"), // freshly settled
					homeRun("p3", "ceo", "child-run-failed", "failed"),
				],
				freshlySettledChildRunIds: new Set([
					"child-run-fresh",
					"child-run-failed",
				]),
			}),
			readChildRunFullResult,
		});

		const result = await runInCoreScope(
			deps,
			wakeInput(["child-run-already", "child-run-fresh", "child-run-failed"]),
		);

		expect(readChildRunFullResult).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				organizationId: "org-1",
				tediId: "cfo",
				runId: "child-run-fresh",
			}),
		);
		expect(result.run.metadata?.kernelInboxWake).toMatchObject({
			completedCount: 1,
			failedCount: 1,
			alreadyDeliveredChildRunIds: ["child-run-already"],
		});
		expect(result.assistantMessage.content).toBe(
			"interpreted fresh-only answer",
		);
	});

	it("tries synthesis when the final message cannot be read and keeps evidence if synthesis fails", async () => {
		// A synthesis that errors (or aborts on the 15s timeout) must not crash the
		// wake; it falls back to the already-loaded, bounded child evidence.
		mockGenerateText.mockRejectedValue(new Error("synthesis aborted"));
		const readChildRunFinalAssistantMessage = vi.fn(async () => {
			throw new Error("read exploded");
		});
		const deps = stubDeps({
			env: await synthEnabledEnvWithModel(),
			reconcileInboxWakeRuns: async () => freshChild,
			readChildRunFinalAssistantMessage,
			readChildRunFullResult: async () => "gmail transcript",
		});

		const result = await runInCoreScope(deps, wakeInput(["child-run-1"]));

		// generateText threw → caught → evidence-bearing fallback, never a crash.
		expect(readChildRunFinalAssistantMessage).toHaveBeenCalledOnce();
		expect(mockGenerateText).toHaveBeenCalledTimes(1);
		expect(mockGenerateText.mock.calls[0]?.[0]).not.toHaveProperty("tools");
		expect(result.assistantMessage.content).toContain(
			"Update from delegated work: 1 task completed.",
		);
		expect(result.assistantMessage.content).toContain("gmail transcript");
		expect(result.run.status).toBe("completed");
	});

	it("RELAY-FIRST: a single fresh child's final assistant message is delivered verbatim — no synthesis pass", async () => {
		// Harness contract: the child's final message IS the return value. With
		// exactly one freshly-completed child and a final message available, the
		// wake must relay it verbatim and never invoke transcript synthesis.
		const readChildRunFullResult = vi.fn(async () => "full transcript");
		const deps = stubDeps({
			env: await synthEnabledEnvWithModel(),
			reconcileInboxWakeRuns: async () => freshChild,
			readChildRunFinalAssistantMessage: async () =>
				"I’m responsive and ready.",
			readChildRunFullResult,
		});

		const result = await runInCoreScope(deps, wakeInput(["child-run-1"]));

		expect(result.assistantMessage.content).toBe("I’m responsive and ready.");
		// Relay short-circuits synthesis entirely.
		expect(mockGenerateText).not.toHaveBeenCalled();
		expect(readChildRunFullResult).not.toHaveBeenCalled();
		expect(result.run.status).toBe("completed");
	});

	it("RELAY-FIRST: multi-child deliveries skip the relay and use cross-child synthesis", async () => {
		mockGenerateText.mockResolvedValue({ text: "cross-child interpretation" });
		const relayCalled: string[] = [];
		let activeReads = 0;
		let maxActiveReads = 0;
		const fixture = await createApiPostgresFixture();
		await seedCoreOrganizations(fixture.db, "org-1");
		await fixture.seed(kernelRuntimeRuns, [
			{
				id: "parent-plan",
				organizationId: "org-1",
				conversationId: "home:main",
				status: "running",
				metadata: {
					redriveInput: { content: "Reply in one concise sentence." },
				},
			},
		]);
		const deps = stubDeps({
			db: fixture.db,
			env: await synthEnabledEnvWithModel(),
			reconcileInboxWakeRuns: async () => ({
				runs: [
					homeRun("p1", "cto", "child-run-1"),
					homeRun("p2", "cfo", "child-run-2"),
				],
				freshlySettledChildRunIds: new Set(["child-run-1", "child-run-2"]),
				synthesisBranches: [
					branch("child-run-1", "cto", true),
					branch("child-run-2", "cfo", true),
				],
			}),
			readChildRunFinalAssistantMessage: async (input) => {
				relayCalled.push(input.runId);
				return "should not be used";
			},
			readChildRunFullResult: async ({ runId }) => {
				activeReads += 1;
				maxActiveReads = Math.max(maxActiveReads, activeReads);
				await Promise.resolve();
				activeReads -= 1;
				return `${runId} transcript`;
			},
		});

		const result = await runInCoreScope(
			deps,
			wakeInput(["child-run-1", "child-run-2"]),
		);

		// Two fresh children → relay branch must not even be consulted.
		expect(relayCalled).toHaveLength(0);
		expect(maxActiveReads).toBe(2);
		expect(result.assistantMessage.content).toBe("cross-child interpretation");
		const synthesisCall = mockGenerateText.mock.calls[0]?.[0] as
			| { messages?: Array<{ content?: string }> }
			| undefined;
		expect(synthesisCall?.messages?.[0]?.content).toContain(
			"=== Original operator request ===\nReply in one concise sentence.",
		);
		expect(synthesisCall?.messages?.[0]?.content).toContain(
			"child-run-1 transcript",
		);
		expect(synthesisCall?.messages?.[0]?.content).toContain(
			"child-run-2 transcript",
		);
	});
});

describe("runKernelTurnWork operator-cancel gates (P0)", () => {
	function runningDelegationDeps(overrides: Partial<KernelTurnWorkDeps>) {
		return stubDeps({
			db: sequencedSelectDbProxy([{ status: "running", metadata: {} }]),
			kernel: autoDelegateKernel(),
			...overrides,
		});
	}

	it.each([
		{
			name: "a delegation route (pre-dispatch gate)",
			kernel: autoDelegateKernel(),
		},
		{
			name: "an answer route (pre-materialize gate)",
			kernel: (async () => ({
				route: route({ answer: "On it — delegating to CTO now." }),
				assistantContent: "On it — delegating to CTO now.",
				evidence: null,
			})) as KernelTurnWorkDeps["kernel"],
		},
		{
			// KernelDO.cancelTurn aborts the planner pass after the cancel core
			// already marked the row canceled.
			name: "a planner aborted mid-pass",
			kernel: (async () => {
				throw new DOMException(
					"kernel turn run-1 canceled by operator",
					"AbortError",
				);
			}) as KernelTurnWorkDeps["kernel"],
		},
	])(
		"a run already canceled before $name settles with only the canceled marker",
		async ({ kernel }) => {
			const events: HomeTurnRuntimeEventInput[] = [];
			const dispatch = vi.fn();
			const deps = stubDeps({
				db: sequencedSelectDbProxy([{ status: "canceled", metadata: {} }]),
				kernel,
				dispatchAutoDelegation: dispatch,
				insertKernelRuntimeEvent: recordingInsert(events),
			});
			const result = await runKernelTurnWork(deps, turnInput());

			expect(dispatch).not.toHaveBeenCalled();
			expect(result.run.status).toBe("canceled");
			expect(result.assistantMessage.content).toBe(CANCELED_MARKER);
			// The marker is the only transcript row: no completion or provider
			// failure shadows the cancel core's own run.canceled event.
			expect(
				events.map((event) => [event.kind, event.payload?.content]),
			).toEqual([["message.completed", CANCELED_MARKER]]);
		},
	);

	it("replaces the optimistic delegation promise when dispatch fails", async () => {
		const capturedEvents: HomeTurnRuntimeEventInput[] = [];
		const deps = runningDelegationDeps({
			dispatchAutoDelegation: vi.fn(async () => ({
				childRunId: "tedi-cto:mcp:run-1_auto_tedi-cto",
				status: "failed" as const,
				error: "Workflow image upload requires admitted custody",
			})),
			insertKernelRuntimeEvent: recordingInsert(capturedEvents),
		});
		const result = await runKernelTurnWork(deps, turnInput());

		expect(result.status).toBe("failed");
		expect(result.assistantMessage.content).toContain("failed during dispatch");
		expect(result.assistantMessage.content).not.toContain("On it");
		expect(result.assistantMessage.content).not.toContain("admitted custody");
		expect(
			capturedEvents.find((event) => event.kind === "message.completed")
				?.payload?.content,
		).toBe(result.assistantMessage.content);
	});

	const WORK_ID = "11111111-1111-4111-8111-111111111111";

	it.each([
		{
			name: "runtime",
			runRowMetadata: {},
			runtimeMetadata: { workItemId: WORK_ID },
		},
		{
			name: "run",
			runRowMetadata: { workItemId: WORK_ID },
			runtimeMetadata: {},
		},
		{
			name: "matching",
			runRowMetadata: { workItemId: WORK_ID },
			runtimeMetadata: { workItemId: ` ${WORK_ID} ` },
		},
	])(
		"admits and dispatches $name selected Work without replacing its identity",
		async ({ runRowMetadata, runtimeMetadata }) => {
			const create = vi.fn(async () => WORK_ID);
			const dispatch = vi.fn(async () => ({
				childRunId: "selected-child",
				status: "queued" as const,
			}));
			const result = await runKernelTurnWork(
				runningDelegationDeps({
					createDelegationWorkItem: create,
					dispatchAutoDelegation: dispatch,
				}),
				{ ...turnInput(), runRowMetadata, runtimeMetadata },
			);
			expect(create).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({ workItemId: WORK_ID }),
			);
			expect(dispatch).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({ workItemId: WORK_ID }),
			);
			expect(result.run.metadata).toMatchObject({ workItemId: WORK_ID });
		},
	);

	it.each([
		...[null, "   ", "not-a-work-id"].map((workItemId) => ({
			name: `malformed ${JSON.stringify(workItemId)}`,
			runRowMetadata: {},
			runtimeMetadata: { workItemId },
		})),
		{
			name: "conflicting run and runtime",
			runRowMetadata: { workItemId: WORK_ID },
			runtimeMetadata: { workItemId: "22222222-2222-4222-8222-222222222222" },
		},
	])(
		"refuses $name selected Work before admission or dispatch",
		async ({ runRowMetadata, runtimeMetadata }) => {
			const create = vi.fn();
			const dispatch = vi.fn();
			const result = await runKernelTurnWork(
				runningDelegationDeps({
					createDelegationWorkItem: create,
					dispatchAutoDelegation: dispatch,
				}),
				{ ...turnInput(), runRowMetadata, runtimeMetadata },
			);
			expect(create).not.toHaveBeenCalled();
			expect(dispatch).not.toHaveBeenCalled();
			expect(result.status).toBe("failed");
		},
	);

	it.each([
		{
			name: "denies the selected Work",
			create: async () => {
				throw new Error("denied admission");
			},
		},
		{
			name: "returns a different Work",
			create: async () => "22222222-2222-4222-8222-222222222222",
		},
	])("refuses dispatch when admission $name", async ({ create: admit }) => {
		const create = vi.fn(admit);
		const dispatch = vi.fn();
		const result = await runKernelTurnWork(
			runningDelegationDeps({
				createDelegationWorkItem: create,
				dispatchAutoDelegation: dispatch,
			}),
			{ ...turnInput(), runtimeMetadata: { workItemId: WORK_ID } },
		);
		expect(create).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ workItemId: WORK_ID }),
		);
		expect(dispatch).not.toHaveBeenCalled();
		expect(result.status).toBe("failed");
		expect(result.run.metadata).not.toHaveProperty("workItemId");
	});

	it("admits Work before dispatching a router-selected delegation with the full request", async () => {
		const createDelegationWorkItem = vi.fn(async () => "work-item-1");
		const predictAutoDelegationChildRunId = vi.fn(
			() => "tedi-cto:mcp:run-1_auto_tedi-cto",
		);
		const dispatch = vi.fn(async () => ({
			childRunId: "tedi-cto:mcp:run-1_auto_tedi-cto",
			status: "queued" as const,
		}));
		const deps = runningDelegationDeps({
			createDelegationWorkItem,
			predictAutoDelegationChildRunId,
			dispatchAutoDelegation: dispatch,
		});

		const content = `Please review the roadmap.\n${"Relevant detail. ".repeat(200)}\nAcceptance: retain the independent oracle.`;
		const result = await runKernelTurnWork(deps, { ...turnInput(), content });

		expect(predictAutoDelegationChildRunId).toHaveBeenCalledWith({
			homeRunId: "run-1",
			delegatedTediId: "tedi-cto",
		});
		expect(createDelegationWorkItem).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				childRunId: "tedi-cto:mcp:run-1_auto_tedi-cto",
				content,
			}),
		);
		expect(dispatch).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ workItemId: "work-item-1", content }),
		);
		expect(createDelegationWorkItem.mock.invocationCallOrder[0]).toBeLessThan(
			dispatch.mock.invocationCallOrder[0],
		);
		expect(result.status).toBe("queued");
		expect(result.run).toMatchObject({
			childRunId: "tedi-cto:mcp:run-1_auto_tedi-cto",
			metadata: { workItemId: "work-item-1" },
		});
	});

	it("fails closed instead of dispatching an unauthorizable supervised child", async () => {
		const dispatch = vi.fn();
		const deps = runningDelegationDeps({
			createDelegationWorkItem: undefined,
			predictAutoDelegationChildRunId: undefined,
			dispatchAutoDelegation: dispatch,
		});

		const result = await runKernelTurnWork(deps, turnInput());

		expect(dispatch).not.toHaveBeenCalled();
		expect(result.run.status).toBe("failed");
		expect(result.run.metadata).toMatchObject({
			homeAutoDispatch: {
				status: "failed",
				error:
					"supervised delegation requires Work Item minting and a deterministic child run id",
			},
		});
	});

	it("keeps an earlier approval gate when a follow-up is classified automatic", async () => {
		const dispatch = vi.fn();
		const deps = stubDeps({
			db: sequencedSelectDbProxy([
				{ id: "pending-request" },
				{ status: "running", metadata: {} },
			]),
			kernel: autoDelegateKernel(),
			dispatchAutoDelegation: dispatch,
		});
		const result = await runKernelTurnWork(deps, turnInput());
		expect(dispatch).not.toHaveBeenCalled();
		expect(result.run.status).toBe("completed");
		expect(result.run.metadata).toMatchObject({
			pendingDelegationRunId: "pending-request",
			homeDelegation: null,
		});
	});

	it("a cancel that lands AFTER a successful dispatch settles with the stopping marker and persists the child link for reconcile", async () => {
		const updateSets: Array<Record<string, unknown>> = [];
		const capturedEvents: HomeTurnRuntimeEventInput[] = [];
		const dispatch = vi.fn(async () => ({
			childRunId: "tedi-cto:mcp:run-1_auto_tedi-cto",
			childConversationId: "agent:main:delegation-x",
			status: "queued" as const,
		}));
		const stopCanceledAutoDelegation = vi.fn(async () => ({
			attempted: true,
			outcome: "succeeded" as const,
		}));
		const deps = stubDeps({
			// Gate 1 (pre-dispatch) sees `running`; gate 2 (pre-materialize) sees
			// `canceled` — the exact race where the spawn slipped through.
			db: sequencedSelectDbProxy(
				[
					{}, // No earlier pending delegation.
					{ status: "running", metadata: {} },
					{ status: "canceled", metadata: {} },
				],
				updateSets,
			),
			kernel: autoDelegateKernel(),
			dispatchAutoDelegation: dispatch,
			stopCanceledAutoDelegation,
			insertKernelRuntimeEvent: recordingInsert(capturedEvents),
		});
		const result = await runKernelTurnWork(deps, turnInput());

		expect(dispatch).toHaveBeenCalledTimes(1);
		expect(result.run.status).toBe("canceled");
		expect(result.assistantMessage.content).toBe(
			"Turn canceled — stopping the delegated run.",
		);
		// The parent↔child link is persisted onto the canceled row so the
		// run-set reconcile can stop the child on the next read.
		const linkSet = updateSets.find(
			(set) => set.childRunId === "tedi-cto:mcp:run-1_auto_tedi-cto",
		);
		expect(linkSet?.delegatedTediId).toBe("tedi-cto");
		expect(
			(linkSet?.metadata as Record<string, unknown> | undefined)
				?.homeAutoDispatch,
		).toMatchObject({
			childRunId: "tedi-cto:mcp:run-1_auto_tedi-cto",
			canceledAfterDispatch: true,
		});
		expect(stopCanceledAutoDelegation).toHaveBeenCalledExactlyOnceWith({
			organizationId: "org-1",
			delegatedTediId: "tedi-cto",
			childRunId: "tedi-cto:mcp:run-1_auto_tedi-cto",
			childConversationId: "agent:main:delegation-x",
			reason: "Parent Home run canceled by operator",
		});
		const marker = capturedEvents.find((e) => e.kind === "message.completed");
		expect(marker?.payload?.content).toBe(
			"Turn canceled — stopping the delegated run.",
		);
	});
});

vi.mock("@tedix/db/queries/billing/provider-usage-prices", () => ({
	createProviderModelRateLookup: () => async () => [
		{
			id: "rate",
			inputMicrousdPerMillion: 1_000_000,
			outputMicrousdPerMillion: 1_000_000,
			cacheReadMicrousdPerMillion: 0,
			cacheWriteMicrousdPerMillion: 0,
		},
	],
}));
describe("turn cost persists failed operation observations", () => {
	it("retains a priced failed-parse subtotal when every route ultimately fails", async () => {
		const metadata: Record<string, unknown>[] = [];
		const identity = {
			provider: "workers-ai",
			requestModel: "@cf/test",
			gatewayAccountId: "account",
			gatewayId: "gateway",
			transportKind: "workers-ai-binding",
			apiKind: "workers-ai-chat",
			providerResource: null,
			providerOrigin: null,
			deployment: null,
		} as const;
		const kernel = vi.fn<KernelTurnWorkDeps["kernel"]>(async (args) => {
			args.onExecutionAttempts?.([
				{
					identity,
					executionId: "failed-parse",
					occurredAt: "2026-06-11T00:00:02.000Z",
					usage: {
						inputTokens: 100,
						outputTokens: 20,
						cacheReadTokens: 0,
						cacheWriteTokens: 0,
					},
				},
				{
					identity,
					executionId: "failed-network",
					occurredAt: "2026-06-11T00:00:03.000Z",
				},
			]);
			return null;
		});
		const env = {
			TEDIX_FLEET_AUTHORITY_MODE: "co-located",
			CORE_HYPERDRIVE: { connectionString: "postgres://unused/tedix" },
		} as CloudflareEnv;
		await withCoreStore(env, () =>
			runKernelTurnWork(
				stubDeps({
					db: capturingDbProxy(metadata),
					env,
					kernel,
				}),
				{
					...turnInput(),
					runtimeMetadata: {
						source: "kernelRuntime.enqueueMessage",
						workItemId: "work-item-1",
					},
				},
			),
		);
		expect(kernel).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				runId: "run-1",
				workItemId: "work-item-1",
				inferenceSource: "kernel:kernelRuntime.enqueueMessage",
				conversationId: "home:main",
			}),
		);
		const body = metadata.find((row) => row.bodyExecutionResult)
			?.bodyExecutionResult as BodyExecutionResult;
		expect(body.cost).toMatchObject({
			modelCostUsd: null,
			totalCostUsd: null,
			pricing: {
				knownSubtotalUsd: 0.00012,
				attemptCount: 2,
				pricedAttemptCount: 1,
				costCompleteness: "partial",
				reason: "missing_attempt_usage",
			},
		});
	});
});

describe("runKernelTurnWork agent-in-the-loop delegation review", () => {
	const heldDelegationKernel = (
		approver: { tediId: string; label: string } | null,
	) =>
		delegationKernel(
			{
				mode: "needs_approval",
				approvalRoute: "agent",
				canAutoDispatch: false,
				reason: "target lacks a matching production entrustment",
			},
			{
				route: route({
					routeKind: "delegate_tedi",
					targetTediId: "tedi-cpo",
					targetTediLabel: "CPO",
					risk: "medium",
					targetActivityId: "activity-roadmap",
				}),
				assistantContent: approver
					? `I'll ask CPO to review the roadmap. ${approver.label} decides whether it starts.`
					: "I'll ask CPO to review the roadmap. Approve below to start.",
			},
			{ approver, target: { id: "tedi-cpo", label: "CPO" } },
		);

	it("creates the held Work Item + proposal for the approver and wakes it after parking", async () => {
		const metadataPatches: Array<Record<string, unknown>> = [];
		const order: string[] = [];
		const requestDelegationAgentReview = vi.fn(async (input) => {
			return {
				status: "pending" as const,
				approverTediId: input.approverTediId,
				approverTediLabel: input.approverTediLabel,
				proposalId: "proposal-1",
				proposalVersion: 1,
				workItemId: "wi-held-1",
				requestedAt: input.requestedAt,
				expiresAt: input.expiresAt,
			};
		});
		const wakeDelegationAgentReview = vi.fn(async () => {
			order.push("wake");
		});
		const onProgress = vi.fn();
		const deps = stubDeps({
			db: capturingDbProxy(metadataPatches),
			kernel: heldDelegationKernel({ tediId: "tedi-cto", label: "CTO" }),
			requestDelegationAgentReview,
			wakeDelegationAgentReview,
			insertKernelRuntimeEvent: async (event) => {
				order.push(event.kind);
				return toEvent(event);
			},
			onProgress,
		});

		const result = await runKernelTurnWork(deps, turnInput());

		expect(result.status).toBe("requires_approval");
		expect(requestDelegationAgentReview).toHaveBeenCalledWith(
			expect.objectContaining({
				organizationId: "org-1",
				homeRunId: "run-1",
				approverTediId: "tedi-cto",
				targetTediId: "tedi-cpo",
				holdReason: expect.stringContaining("entrustment"),
				route: expect.objectContaining({
					risk: "medium",
					targetActivityId: "activity-roadmap",
				}),
			}),
		);
		// 24h default approval TTL from the governance TTL resolver.
		const request = requestDelegationAgentReview.mock.calls[0]?.[0];
		expect(
			Date.parse(request.expiresAt) - Date.parse(request.requestedAt),
		).toBe(24 * 3_600_000);
		expect(wakeDelegationAgentReview).toHaveBeenCalledWith({
			organizationId: "org-1",
			proposalId: "proposal-1",
		});
		expect(
			order.filter((step) => step === "approval.requested" || step === "wake"),
		).toEqual(["approval.requested", "wake"]);
		expect(onProgress).toHaveBeenCalledWith(
			expect.objectContaining({ stage: "Awaiting CTO decision" }),
		);
		const runPatch = metadataPatches.find((patch) => "homeDelegation" in patch);
		expect(runPatch?.homeDelegation).toMatchObject({
			agentReview: {
				status: "pending",
				approverTediId: "tedi-cto",
				proposalId: "proposal-1",
				workItemId: "wi-held-1",
			},
		});
	});

	it("falls back to the operator card when the review cannot be requested", async () => {
		const metadataPatches: Array<Record<string, unknown>> = [];
		const wakeDelegationAgentReview = vi.fn();
		const deps = stubDeps({
			db: capturingDbProxy(metadataPatches),
			kernel: heldDelegationKernel({ tediId: "tedi-cto", label: "CTO" }),
			requestDelegationAgentReview: async () => {
				throw new Error("Designated approver is not eligible");
			},
			wakeDelegationAgentReview,
		});

		const result = await runKernelTurnWork(deps, turnInput());

		expect(result.status).toBe("requires_approval");
		expect(wakeDelegationAgentReview).not.toHaveBeenCalled();
		const runPatch = metadataPatches.find((patch) => "homeDelegation" in patch);
		expect(runPatch?.homeDelegation).toMatchObject({
			agentReview: {
				status: "unavailable",
				approverTediId: "tedi-cto",
				reason: expect.stringContaining("not eligible"),
			},
		});
		expect(result.assistantMessage.content).toBe(
			"I'll ask CPO to review the roadmap. Approve below to start.",
		);
	});

	it("does not engage an agent when no approver resolved", async () => {
		const requestDelegationAgentReview = vi.fn();
		const deps = stubDeps({
			kernel: heldDelegationKernel(null),
			requestDelegationAgentReview,
		});
		const result = await runKernelTurnWork(deps, turnInput());
		expect(result.status).toBe("requires_approval");
		expect(requestDelegationAgentReview).not.toHaveBeenCalled();
	});

	it("keeps the operator card when the run is already bound to a canonical Work Item", async () => {
		const metadataPatches: Array<Record<string, unknown>> = [];
		const requestDelegationAgentReview = vi.fn();
		const deps = stubDeps({
			db: capturingDbProxy(metadataPatches),
			kernel: heldDelegationKernel({ tediId: "tedi-cto", label: "CTO" }),
			requestDelegationAgentReview,
		});
		await runKernelTurnWork(deps, {
			...turnInput(),
			runtimeMetadata: { workItemId: "wi-canonical" },
		});
		expect(requestDelegationAgentReview).not.toHaveBeenCalled();
		const runPatch = metadataPatches.find((patch) => "homeDelegation" in patch);
		expect(runPatch?.homeDelegation).toMatchObject({
			agentReview: {
				status: "unavailable",
				reason: expect.stringContaining("wi-canonical"),
			},
		});
	});
});

it("threads the steward targets and admitted external agent identity into the kernel", async () => {
	const targets = [
		{
			id: "11111111-1111-4111-8111-111111111111",
			expectedWorkItemVersion: 2,
			repositoryTargetId: "configured-os",
		},
	];
	const input = {
		...turnInput(),
		descopeUserId: undefined,
		externalAgentPrincipalId: "agent-1",
	};
	input.runtimeMetadata.stewardCloseoutTargets = targets;
	const kernel = vi.fn(answerKernel("Handled here."));
	await runKernelTurnWork(stubDeps({ kernel }), input);
	expect(kernel).toHaveBeenCalledWith(
		expect.objectContaining({
			stewardCloseoutTargets: targets,
			externalAgentPrincipalId: "agent-1",
		}),
	);
});
