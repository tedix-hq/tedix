import "@tedix/db/test/register-mocked-d1-client";
/**
 * `runKernel` pass loop — compaction is re-checked after every step, not once
 * per turn.
 *
 * The turn used to assemble ONCE, hydrate the attachment bodies into the replay
 * AFTER that measurement, and prompt. Anything that grew the prompt in between —
 * the hydrated bodies, or whatever the provider actually charged for the LAST
 * persisted step — was discovered only when the provider threw, so the overflow
 * retry became the routine path instead of the backstop.
 *
 * These pin the replacement:
 *   - a step whose measured prompt crosses the trigger folds BEFORE the model
 *     is prompted (the pass ends without prompting; the reload folds),
 *   - a provider that reported no usage triggers a reload-and-remeasure so the
 *     turn-start estimator measures the whole prompt,
 *   - the reactive overflow arm still catches an estimator miss,
 *   - an operator cancel ends the turn AHEAD of compaction.
 */

import { assert, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { KernelContext } from "./context-types";
import type { KernelRouteDecision } from "./route-schema";

// This suite isolates turn orchestration; model publication IO is supplied
// explicitly while the real synchronous provider selector remains in use.
vi.mock("@tedix/db/queries/runner-policy", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tedix/db/queries/runner-policy")>()),
	getOrganizationRunnerPolicy: async () => undefined,
}));
vi.mock("@tedix/db/queries/model-catalog", async () => {
	const { modelCatalogConfig, modelCatalogEntry } =
		await import("@tedix/api-contract/test/model-catalog");
	return {
		getPublishedModelCatalog: vi.fn(async () =>
			modelCatalogConfig([modelCatalogEntry("workers-ai/@cf/example/route")]),
		),
	};
});

vi.mock("./context-assembly", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./context-assembly")>();
	return { ...actual, assembleHomeContext: vi.fn() };
});
vi.mock("./route-planner", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./route-planner")>();
	return { ...actual, planKernelRoute: vi.fn() };
});
vi.mock("./attachment-content", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./attachment-content")>();
	return { ...actual, hydrateHomeHistory: vi.fn() };
});

const { assembleHomeContext } = await import("./context-assembly");
const { planKernelRoute } = await import("./route-planner");
const { hydrateHomeHistory } = await import("./attachment-content");
const { runKernel } = await import("./index");

const assemble = vi.mocked(assembleHomeContext);
const plan = vi.mocked(planKernelRoute);
const hydrate = vi.mocked(hydrateHomeHistory);

const ROUTE: KernelRouteDecision = {
	routeKind: "answer_in_home",
	rationale: "Answer directly.",
	risk: "low",
	confidence: 0.9,
	effortClass: "single_read",
	answer: "Folded, then answered.",
	targetTediId: null,
	targetTediLabel: null,
	toolIntent: null,
	workflowHint: null,
	clarifyingQuestion: null,
	evidenceExpectation: null,
};

function context(overrides?: Partial<KernelContext>): KernelContext {
	return {
		workspace: null,
		tedis: [],
		apps: [],
		workflows: [],
		conversationCapabilities: [],
		conversationArtifactPins: [],
		workItems: [],
		facts: [],
		rationale: [],
		speaker: null,
		history: [
			{ role: "user", content: "earlier ask" },
			{ role: "assistant", content: "earlier answer" },
		],
		promptCharsEstimate: 5_000,
		lastStepPromptTokens: null,
		...overrides,
	} as KernelContext;
}

/** Ordered trace of what the turn did, so "before the model call" is provable. */
let trace: string[] = [];

function call(index: number) {
	return assemble.mock.calls[index]?.[2];
}

function assembleWith(overrides: Partial<KernelContext>) {
	assemble.mockImplementation(async () => {
		trace.push("assemble");
		return context(overrides);
	});
}

function hydrateWith(body: string) {
	hydrate.mockImplementation(async (history) =>
		history.map((message) =>
			message.role === "user"
				? { ...message, content: message.content + body }
				: message,
		),
	);
}

async function run(args?: { abortSignal?: AbortSignal }) {
	return runKernel({
		db: {} as never,
		// The synthetic catalog and AI binding select the Workers AI lane.
		env: {
			DB: {} as D1Database,
			AI: {},
			KERNEL_MODEL_REF: "workers-ai/@cf/example/route",
		} as never,
		organizationId: "org-step",
		conversationId: "home:step",
		content: "ship the compaction fix",
		...(args?.abortSignal ? { abortSignal: args.abortSignal } : {}),
	});
}

beforeEach(() => {
	trace = [];
	assemble.mockReset();
	plan.mockReset();
	hydrate.mockReset();
	hydrate.mockImplementation(async (history) => [...history]);
	plan.mockImplementation(async () => {
		trace.push("plan");
		return { ...ROUTE, usage: null } as never;
	});
});

describe("runKernel — per-step compaction re-check", () => {
	it("folds before planning when provider usage exceeds the trigger despite a low estimate", async () => {
		assembleWith({ lastStepPromptTokens: 21_000 });

		await run();

		expect(trace).toEqual(["assemble", "assemble", "plan"]);
		expect(call(0)?.forceCompaction).toBeFalsy();
		expect(call(1)?.forceCompaction).toBe(true);
		expect(call(1)?.measuredPromptTokens).toBe(21_000);
		expect(call(1)?.maxPromptTokens).toBe(call(0)?.maxPromptTokens);
	});

	it("a provider that reported no usage triggers a reload-and-remeasure", async () => {
		assembleWith({ lastStepPromptTokens: null });
		const body = "x".repeat(40_000);
		hydrateWith(body);

		await run();

		expect(trace).toEqual(["assemble", "assemble", "plan"]);
		expect(call(1)?.forceCompaction).toBeFalsy();
		expect(call(1)?.measuredPromptTokens).toBeNull();
		expect(call(1)?.extraPromptChars).toBe(body.length);
	});

	it("an unmeasured step whose hydrated prompt crosses the trigger still folds", async () => {
		assembleWith({ promptCharsEstimate: 70_000 });
		hydrateWith("x".repeat(10_000));

		await run();

		expect(trace).toEqual(["assemble", "assemble", "plan"]);
		expect(call(1)?.forceCompaction).toBe(true);
	});

	it("skips compaction after operator cancellation", async () => {
		assembleWith({ lastStepPromptTokens: 21_000 });
		const controller = new AbortController();
		controller.abort();

		await run({ abortSignal: controller.signal });

		expect(assemble).toHaveBeenCalledTimes(1);
		expect(call(0)?.forceCompaction).toBeFalsy();
	});

	it("prompts below the trigger and retries at half budget on provider overflow", async () => {
		assembleWith({ lastStepPromptTokens: 1_000 });
		plan.mockImplementationOnce(async () => {
			trace.push("plan");
			throw new Error("This model's maximum context length is 24000 tokens");
		});

		const result = await run();

		expect(trace).toEqual(["assemble", "plan", "assemble", "plan"]);
		const initialBudget = call(0)?.maxPromptTokens;
		assert.isDefined(initialBudget);
		expect(call(1)?.maxPromptTokens).toBe(initialBudget / 2);
		expect(call(1)?.forceCompaction).toBe(true);
		expect(result?.contextManifest.budgetTokens).toBe(call(1)?.maxPromptTokens);
	});

	it("a second overflow is a real failure, not an estimator miss", async () => {
		assemble.mockImplementation(async () => context({}));
		plan.mockImplementation(async () => {
			throw new Error("prompt is too long");
		});

		await expect(run()).rejects.toThrow("prompt is too long");
		expect(plan).toHaveBeenCalledTimes(2);
	});

	it("a non-overflow provider error is never retried", async () => {
		assemble.mockImplementation(async () => context({}));
		plan.mockImplementation(async () => {
			throw new Error("429 rate limited");
		});

		await expect(run()).rejects.toThrow("429 rate limited");
		expect(plan).toHaveBeenCalledTimes(1);
		expect(assemble).toHaveBeenCalledTimes(1);
	});
});
