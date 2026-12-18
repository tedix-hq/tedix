import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { MockLanguageModelV3 } from "ai/test";
import {
	JevSettingsSchema,
	parseJevSettings,
} from "@tedix/api-contract/schemas/jev";
import {
	JEV_CONTEXT_BUDGET_BYTES,
	type JevAnswer,
} from "@tedix/workers-ai/jev";
import type { DbClient } from "@tedix/db/client";
import type { KernelContext } from "./context-assembly";
import type { KernelEnv, SelectedKernelModel } from "./llm";
import { HOME_ROUTE_KINDS } from "./route-schema";
import {
	choiceProbability,
	resolveRouteChoice,
	decideHomeRoute,
	routeDecisionAttachments,
	routeDecisionQuestions,
	routeDecisionState,
	type RouteDecisionObservation,
	type RouteChoice,
} from "./route-decision";
import { planKernelRoute } from "./route-planner";
import { executeJevJudgment } from "../../../services/jev-judgment";
vi.mock("../../../services/jev-judgment", () => ({
	executeJevJudgment: vi.fn(),
}));
const context: KernelContext = {
	tedis: [
		{ id: "tedi-orion", slug: "orion", name: "Orion", role: "engineering" },
	],
	apps: [{ slug: "github", name: "GitHub" }],
	workflows: [{ slug: "weekly-brief", title: "Weekly brief" }],
	facts: [],
	workItems: [],
	rationale: [],
	speaker: null,
	history: [],
};
const policy = JevSettingsSchema.parse({}).purposes.homeRoute;
const choice: RouteChoice = {
	routeKind: "answer_in_home",
	targetTediId: null,
	targetTediLabel: null,
	confidence: 0.94,
};
function distribution(
	selected: string,
	options: readonly string[],
	p = 0.94,
): JevAnswer {
	return {
		type: "choice",
		choice: selected,
		confidence: p,
		probabilities: Object.fromEntries(
			options.map((key) => [
				key,
				key === selected ? p : (1 - p) / (options.length - 1),
			]),
		),
	};
}
function observation(
	overrides: Partial<RouteDecisionObservation> = {},
): RouteDecisionObservation {
	return {
		version: 1,
		mode: "shadow",
		model: policy.model,
		threshold: 0.85,
		shadowTurns: 100,
		latencyMs: 12,
		status: "selected",
		choice,
		probabilities: {},
		targetProbabilities: {},
		executionIds: [],
		applied: false,
		routeAgreement: null,
		targetAgreement: null,
		...overrides,
	};
}
function selected(model: MockLanguageModelV3): SelectedKernelModel {
	return {
		model,
		pricingIdentity: null,
		attempts: [],
		forOperation: () => selected(model),
	};
}
function writer(value: unknown) {
	return new MockLanguageModelV3({
		doGenerate: async () => ({
			finishReason: "stop",
			usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
			warnings: [],
			content: [{ type: "text", text: JSON.stringify(value) }],
		}),
	});
}
beforeEach(() => vi.clearAllMocks());
describe("route choice probabilities and policy", () => {
	it("defaults to shadow and requires explicit enforcement", () => {
		expect(policy).toMatchObject({
			mode: "shadow",
			minConfidence: 0.85,
			shadowTurns: 100,
		});
		expect(
			parseJevSettings({
				jev: {
					purposes: { homeRoute: { mode: "enforce", minConfidence: 0.9 } },
				},
			}).purposes.homeRoute.mode,
		).toBe("enforce");
		expect(
			parseJevSettings({
				jev: { purposes: { homeRoute: { minConfidence: 1.1 } } },
			}).enabled,
		).toBe(false);
	});
	it("raises a stored 2s judgment timeout to the measured floor", () => {
		expect(parseJevSettings({ jev: { timeoutMs: 2000 } }).timeoutMs).toBe(4000);
		expect(parseJevSettings({ jev: { timeoutMs: 5000 } }).timeoutMs).toBe(5000);
		expect(parseJevSettings({}).timeoutMs).toBe(4000);
	});
	it.each([
		{
			type: "choice",
			choice: "answer_in_home",
			confidence: 1,
			probabilities: { answer_in_home: 1 },
		},
		{ type: "choice", choice: "unknown", confidence: 1, probabilities: {} },
		{ ...distribution("answer_in_home", HOME_ROUTE_KINDS), confidence: NaN },
		{
			...distribution("answer_in_home", HOME_ROUTE_KINDS),
			probabilities: Object.fromEntries(HOME_ROUTE_KINDS.map((k) => [k, 0.9])),
		},
	])("rejects malformed distributions %#", (answer) => {
		expect(
			choiceProbability(answer as JevAnswer, [...HOME_ROUTE_KINDS]),
		).toBeNull();
	});
	it("requires probabilities for the current live target set", () => {
		const answers = {
			route: distribution("delegate_tedi", HOME_ROUTE_KINDS),
			target: distribution("t0", ["NONE", "t0"], 0.7),
		};
		expect(resolveRouteChoice(answers, context)).toMatchObject({
			targetTediId: "tedi-orion",
			confidence: 0.7,
		});
		expect(resolveRouteChoice(answers, { ...context, tedis: [] })).toBeNull();
		expect(
			resolveRouteChoice(answers, { ...context, delegationAvailable: false }),
		).toBeNull();
	});
	it.each(["admission", "inference"] as const)(
		"bounds stalled %s while holding accounting alive",
		async (phase) => {
			vi.useFakeTimers();
			try {
				let finish!: (value: null) => void;
				vi.mocked(executeJevJudgment).mockImplementationOnce((input) => {
					if (phase === "inference") input.onExecutionAttempts?.([]);
					return new Promise((resolve) => {
						finish = resolve;
					});
				});
				const held: Promise<void>[] = [];
				const pending = decideHomeRoute({
					db: {} as DbClient,
					env: { AI: {} } as KernelEnv,
					gatewayContext: { organizationId: "org-fiction" },
					content: "Hello",
					context,
					policy: { ...policy, timeoutMs: 10 },
					hold: (work) => held.push(work),
				});
				await vi.advanceTimersByTimeAsync(phase === "admission" ? 10_000 : 10);
				const result = await pending;
				expect(result.status).toBe("timeout");
				expect(result.timeoutPhase).toBe(phase);
				expect(held).toHaveLength(1);
				expect(
					vi.mocked(executeJevJudgment).mock.calls[0]![0].signal?.aborted,
				).toBe(true);
				finish(null);
				await held[0];
			} finally {
				vi.useRealTimers();
			}
		},
	);
	it("allows slow admission followed by inference within its own deadline", async () => {
		vi.useFakeTimers();
		try {
			vi.mocked(executeJevJudgment).mockImplementationOnce(async (input) => {
				await new Promise((resolve) => setTimeout(resolve, 1800));
				expect(input.signal?.aborted).toBe(false);
				input.onExecutionAttempts?.([]);
				await new Promise((resolve) => setTimeout(resolve, 300));
				return {
					model: "clef-flash",
					answers: { route: distribution("answer_in_home", HOME_ROUTE_KINDS) },
					usage: { input_tokens: 100, output_tokens: 0 },
				};
			});
			const pending = decideHomeRoute({
				db: {} as DbClient,
				env: { AI: {} } as KernelEnv,
				gatewayContext: { organizationId: "org-fiction" },
				content: "Hello",
				context,
				policy: { ...policy, timeoutMs: 1500 },
				hold: () => undefined,
			});
			await vi.advanceTimersByTimeAsync(2100);
			expect(await pending).toMatchObject({
				status: "selected",
				latencyMs: 2100,
				admissionLatencyMs: 1800,
				inferenceLatencyMs: 300,
				applied: false,
			});
		} finally {
			vi.useRealTimers();
		}
	});
	it("skips an ineligible turn without a judgment", async () => {
		const result = await decideHomeRoute({
			db: {} as DbClient,
			env: { AI: {} } as KernelEnv,
			gatewayContext: { organizationId: "org-fiction" },
			content: "See image",
			context,
			policy,
			ineligible: true,
		});
		expect(result.status).toBe("ineligible");
		expect(executeJevJudgment).not.toHaveBeenCalled();
	});
	it("judges an image-attached request from its attachment manifest", async () => {
		vi.mocked(executeJevJudgment).mockResolvedValueOnce({
			model: "clef-flash",
			answers: { route: distribution("answer_in_home", HOME_ROUTE_KINDS) },
			usage: { input_tokens: 100, output_tokens: 0 },
		});
		const result = await decideHomeRoute({
			db: {} as DbClient,
			env: { AI: {} } as KernelEnv,
			gatewayContext: { organizationId: "org-fiction" },
			content: "fix the loading screen of this app",
			context,
			policy,
			attachments: routeDecisionAttachments(
				[
					{
						type: "image",
						fileName: "loading.png",
						mimeType: "image/png",
						content: "data:image/png;base64,AAAA",
					},
				],
				[
					{
						role: "user",
						content: "earlier",
						attachments: [
							{
								type: "image",
								fileName: "before.png",
								mimeType: "image/png",
								content: "data:image/png;base64,BBBB",
							},
						],
					},
				],
			),
		});
		expect(result.status).toBe("selected");
		const call = vi.mocked(executeJevJudgment).mock.calls[0]![0];
		const state = JSON.parse(call.state.input as string) as {
			attachments: unknown;
		};
		expect(state.attachments).toEqual([
			{ fileName: "loading.png", mimeType: "image/png", type: "image" },
			{
				fileName: "before.png",
				mimeType: "image/png",
				type: "image (earlier message)",
			},
		]);
		expect(call.questions.route.instructions).toContain(
			"attachments lists files",
		);
	});
	it("keeps a long request and history within Clef's request budget", () => {
		const long: KernelContext = {
			...context,
			history: Array.from({ length: 8 }, (_, i) => ({
				role: i % 2 ? ("assistant" as const) : ("user" as const),
				content: `turn ${i} ${"ü".repeat(6_000)}`,
			})),
		};
		const questions = routeDecisionQuestions(long);
		const request = `delegate this to Orion ${"log line\n".repeat(4_000)} thanks`;
		const state = routeDecisionState(request, long, questions);
		const body = JSON.stringify({ model: "clef-flash", state, questions });
		expect(new TextEncoder().encode(body).byteLength).toBeLessThanOrEqual(
			JEV_CONTEXT_BUDGET_BYTES,
		);
		const judged = JSON.parse(state.input) as {
			request: string;
			history: unknown[];
			trimmed?: string;
		};
		expect(judged.request).toMatch(/^delegate this to Orion[\s\S]* thanks$/);
		expect(judged.history.length).toBeGreaterThan(0);
		expect(judged.trimmed).toBeDefined();
		const short = JSON.parse(
			routeDecisionState("hi", context, routeDecisionQuestions(context)).input,
		) as { trimmed?: string };
		expect(short.trimmed).toBeUndefined();
	});
});

describe("two-step route integration", () => {
	it("shadows without changing the old router's verdict", async () => {
		const result = await planKernelRoute({
			content: "Which one?",
			context,
			model: selected(
				writer({
					routeKind: "ask_human",
					answer: null,
					confidence: 0.7,
					details: {
						rationale: "Ambiguous",
						risk: "low",
						effortClass: null,
						clarifyingQuestion: "Which report?",
					},
				}),
			),
			decisionMode: "shadow",
			decisionModel: async () => observation(),
		});
		expect(result?.routeKind).toBe("ask_human");
		expect(result?.routeDecision).toMatchObject({
			applied: false,
			routeAgreement: false,
			latencyMs: 12,
		});
	});
	it("keeps the old router below threshold", async () => {
		const result = await planKernelRoute({
			content: "Hello",
			context,
			model: selected(
				writer({
					routeKind: "answer_in_home",
					answer: "Hello",
					confidence: 0.6,
					details: null,
				}),
			),
			decisionMode: "enforce",
			decisionModel: async () =>
				observation({
					status: "uncertain",
					choice: { ...choice, confidence: 0.8 },
				}),
		});
		expect(result?.confidence).toBe(0.6);
		expect(result?.routeDecision?.applied).toBe(false);
	});
	it("locks the chosen target against writer overrides", async () => {
		const chosen = {
			...choice,
			routeKind: "delegate_tedi" as const,
			targetTediId: "tedi-orion",
			targetTediLabel: "Orion",
		};
		const result = await planKernelRoute({
			content: "Ask Orion to read GitHub commits",
			context,
			model: selected(
				writer({
					routeKind: "answer_in_home",
					targetTediId: "tedi-other",
					rationale: "Read commits",
					risk: "medium",
					effortClass: "single_read",
					evidenceExpectation: "Citations",
					targetActivityId: null,
					plannedToolIds: [],
				}),
			),
			decisionMode: "enforce",
			decisionModel: async () => observation({ choice: chosen }),
		});
		expect(result).toMatchObject({
			routeKind: "delegate_tedi",
			targetTediId: "tedi-orion",
			confidence: 0.94,
		});
	});
	it("fails closed on invalid action details without the routing-trouble notice", async () => {
		const chosen = {
			...choice,
			routeKind: "delegate_tedi" as const,
			targetTediId: "tedi-orion",
			targetTediLabel: "Orion",
		};
		const result = await planKernelRoute({
			content: "Ask Orion to read GitHub commits",
			context,
			model: selected(writer({ garbage: true })),
			decisionMode: "enforce",
			decisionModel: async () => observation({ choice: chosen }),
		});
		expect(result).toMatchObject({
			routeKind: "ask_human",
			confidence: 0.94,
			targetTediId: null,
			plannedToolIds: [],
			recovery: "invalid_route_details",
		});
		expect(result?.routeDecision?.writerFailed).toBe(true);
		expect(result?.answer ?? "").not.toContain("Routing had trouble");
	});
	it("preserves provider failures", async () => {
		const model = new MockLanguageModelV3({
			doGenerate: async () => {
				throw new Error("provider offline");
			},
		});
		await expect(
			planKernelRoute({
				content: "Hello",
				context,
				model: selected(model),
				decisionMode: "enforce",
				decisionModel: async () => observation(),
			}),
		).rejects.toThrow("provider offline");
	});
});
// First two cases preserve the approval-stage Work creation shape of recorded
// failed turns; names, projects and requested work are fictional. Remaining
// cases extend coverage. Supplied judgments do not measure semantic accuracy.
