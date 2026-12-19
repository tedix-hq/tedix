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
	apps: [],
	workflows: [],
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
const delegation: RouteChoice = {
	...choice,
	routeKind: "delegate_tedi",
	targetTediId: "tedi-orion",
	targetTediLabel: "Orion",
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

function judge(overrides: Partial<Parameters<typeof decideHomeRoute>[0]> = {}) {
	return decideHomeRoute({
		db: {} as DbClient,
		env: { AI: {} } as KernelEnv,
		gatewayContext: { organizationId: "org-fiction" },
		content: "Hello",
		context,
		policy,
		...overrides,
	});
}

function answerJudgment(confidence = 0.94) {
	return {
		model: "clef-flash",
		answers: {
			route: distribution("answer_in_home", HOME_ROUTE_KINDS, confidence),
		},
		usage: { input_tokens: 100, output_tokens: 0 },
	};
}

function writer(value: unknown): SelectedKernelModel {
	const model = new MockLanguageModelV3({
		doGenerate: async () => ({
			finishReason: "stop",
			usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
			warnings: [],
			content: [{ type: "text", text: JSON.stringify(value) }],
		}),
	});
	const selected: SelectedKernelModel = {
		model,
		pricingIdentity: null,
		attempts: [],
		forOperation: () => selected,
	};
	return selected;
}
beforeEach(() => vi.clearAllMocks());
describe("route choice probabilities and policy", () => {
	it("raises a stored 2s judgment timeout to the measured floor", () => {
		expect(parseJevSettings({ jev: { timeoutMs: 2000 } }).timeoutMs).toBe(4000);
		expect(parseJevSettings({ jev: { timeoutMs: 5000 } }).timeoutMs).toBe(5000);
	});
	it.each([
		{
			type: "choice",
			choice: "answer_in_home",
			confidence: 1,
			probabilities: { answer_in_home: 1 },
		} satisfies JevAnswer,
		distribution("answer_in_home", HOME_ROUTE_KINDS, 0.1),
	])(
		"rejects incomplete distributions or choices that are not most likely (%#)",
		(answer) => {
			expect(choiceProbability(answer, [...HOME_ROUTE_KINDS])).toBeNull();
		},
	);
	it("requires probabilities for the current live target set", () => {
		const answers = {
			route: distribution("delegate_tedi", HOME_ROUTE_KINDS),
			target: distribution("t0", ["NONE", "t0"], 0.7),
		};
		expect(resolveRouteChoice(answers, context)).toMatchObject({
			targetTediId: "tedi-orion",
			confidence: 0.7,
		});
		expect(
			resolveRouteChoice(answers, {
				...context,
				tedis: [...context.tedis, { ...context.tedis[0]!, id: "tedi-new" }],
			}),
		).toBeNull();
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
				const pending = judge({
					policy: { ...policy, timeoutMs: 10 },
					hold: (work) => held.push(work),
				});
				await vi.advanceTimersByTimeAsync(phase === "admission" ? 10_000 : 10);
				expect(await pending).toMatchObject({
					status: "timeout",
					timeoutPhase: phase,
				});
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
				input.onExecutionAttempts?.([]);
				await new Promise((resolve) => setTimeout(resolve, 300));
				return answerJudgment();
			});
			const pending = judge({
				policy: { ...policy, timeoutMs: 1500 },
				hold: () => undefined,
			});
			await vi.advanceTimersByTimeAsync(2100);
			expect(await pending).toMatchObject({
				status: "selected",
				admissionLatencyMs: 1800,
				inferenceLatencyMs: 300,
			});
		} finally {
			vi.useRealTimers();
		}
	});
	it("skips an ineligible turn without a judgment", async () => {
		const result = await judge({ ineligible: true });
		expect(result.status).toBe("ineligible");
		expect(executeJevJudgment).not.toHaveBeenCalled();
	});
	it("judges an image-attached request from its attachment manifest", async () => {
		vi.mocked(executeJevJudgment).mockResolvedValueOnce(answerJudgment());
		const image = {
			type: "image" as const,
			fileName: "loading.png",
			mimeType: "image/png",
			content: "data:image/png;base64,AAAA",
		};
		const result = await judge({
			attachments: routeDecisionAttachments(
				[image],
				[
					{
						role: "user",
						content: "earlier",
						attachments: [{ ...image, fileName: "before.png" }],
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
		};
		expect(judged.request).toMatch(/^delegate this to Orion[\s\S]* thanks$/);
		expect(judged.history.length).toBeGreaterThan(0);
	});
});

describe("two-step route integration", () => {
	it.each([
		{ mode: policy.mode, confidence: 0.94, status: "selected" },
		{ mode: "enforce" as const, confidence: 0.8, status: "uncertain" },
	])(
		"keeps the router verdict and records a $status decision in $mode mode",
		async ({ mode, confidence, status }) => {
			vi.mocked(executeJevJudgment).mockResolvedValueOnce(
				answerJudgment(confidence),
			);
			const result = await planKernelRoute({
				content: "Which one?",
				context,
				model: writer({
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
				decisionMode: mode,
				decisionModel: () =>
					judge({ content: "Which one?", policy: { ...policy, mode } }),
			});
			expect(result).toMatchObject({
				routeKind: "ask_human",
				routeDecision: { status, applied: false, routeAgreement: false },
			});
		},
	);
	it("locks the chosen target against writer overrides", async () => {
		const result = await planKernelRoute({
			content: "Ask Orion to read GitHub commits",
			context,
			model: writer({
				routeKind: "answer_in_home",
				targetTediId: "tedi-other",
				rationale: "Read commits",
				risk: "medium",
				effortClass: "single_read",
				evidenceExpectation: "Citations",
				targetActivityId: null,
				plannedToolIds: [],
			}),
			decisionMode: "enforce",
			decisionModel: async () => observation({ choice: delegation }),
		});
		expect(result).toMatchObject({
			routeKind: "delegate_tedi",
			targetTediId: "tedi-orion",
			routeDecision: { applied: true, targetAgreement: true },
		});
	});
	it("fails closed on invalid action details without the routing-trouble notice", async () => {
		const result = await planKernelRoute({
			content: "Ask Orion to read GitHub commits",
			context,
			model: writer({ garbage: true }),
			decisionMode: "enforce",
			decisionModel: async () => observation({ choice: delegation }),
		});
		expect(result).toMatchObject({
			routeKind: "ask_human",
			targetTediId: null,
			plannedToolIds: [],
			recovery: "invalid_route_details",
			routeDecision: { writerFailed: true },
		});
		expect(result?.answer ?? "").not.toContain("Routing had trouble");
	});
});
