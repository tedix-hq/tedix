import "@tedix/db/test/register-mocked-d1-client";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import { assembleHomeContext } from "./context-assembly";
import type { KernelContext } from "./context-types";
import { runKernel } from "./index";
import type { KernelTurnInput } from "./kernel-types";
import { planKernelRoute } from "./route-planner";
import type { PlanKernelRouteResult } from "./route-planner-types";
import {
	constrainUnavailableDelegation,
	renderDelegationResponse,
	renderRouteResponse,
} from "./route-response";
import type { KernelRouteDecision } from "./route-schema";
import { readOrgDispatchPolicyLayer } from "./tedi-delegation-policy";
import { renderWriteDeclined } from "./write-proposal-declines";

const modelRef = "workers-ai/@cf/example/route";

vi.mock("@tedix/db/queries/runner-policy", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tedix/db/queries/runner-policy")>()),
	getOrganizationRunnerPolicy: async () => undefined,
}));
vi.mock("@tedix/db/queries/model-catalog", async () => {
	const { modelCatalogConfig, modelCatalogEntry } =
		await import("@tedix/api-contract/test/model-catalog");
	return {
		getPublishedModelCatalog: async () =>
			modelCatalogConfig([modelCatalogEntry(modelRef)]),
	};
});

vi.mock("./context-assembly", async (importOriginal) => ({
	...(await importOriginal<typeof import("./context-assembly")>()),
	assembleHomeContext: vi.fn(),
}));
vi.mock("./route-planner", async (importOriginal) => ({
	...(await importOriginal<typeof import("./route-planner")>()),
	planKernelRoute: vi.fn(),
}));
vi.mock("./tedi-delegation-policy", async (importOriginal) => ({
	...(await importOriginal<typeof import("./tedi-delegation-policy")>()),
	readOrgDispatchPolicyLayer: vi.fn(),
}));

const cto = { id: "tedi-cto", slug: "cto", name: "CTO" };
const answerRoute: KernelRouteDecision = {
	routeKind: "answer_in_home",
	rationale: "Answer directly.",
	risk: "low",
	confidence: 1,
	effortClass: "single_read",
	answer: null,
	targetTediId: null,
	targetTediLabel: null,
	plannedToolIds: [],
	toolIntent: null,
	workflowHint: null,
	clarifyingQuestion: null,
	evidenceExpectation: null,
};
const delegationRoute: KernelRouteDecision = {
	...answerRoute,
	routeKind: "delegate_tedi",
	targetTediId: cto.id,
	targetTediLabel: cto.name,
};

it("describes delegation without claiming it has started", () => {
	const route = constrainUnavailableDelegation(delegationRoute, undefined);
	expect(renderRouteResponse(route)).toMatch(/CTO.*hasn't started/);
});

it("clears delegation targets when the installation cannot delegate", () => {
	const unavailable = constrainUnavailableDelegation(delegationRoute, false);
	expect(unavailable).toMatchObject({
		routeKind: "answer_in_home",
		targetTediId: null,
	});
	expect(renderRouteResponse(unavailable)).toContain("does not run tedis");

	const handoff = {
		...delegationRoute,
		routeKind: "suggest_handoff",
	} satisfies KernelRouteDecision;
	expect(constrainUnavailableDelegation(handoff, false)).toMatchObject({
		routeKind: "answer_in_home",
		targetTediId: null,
	});
});

it("asks for approval before starting a held delegation", () => {
	const message = renderDelegationResponse(delegationRoute, {
		workOrder: {
			objective: "Review the CLI",
			outputContract: "Return one finding",
			toolGuidance: [],
			boundaries: [],
			sourceContent: "Review the CLI",
			targetTediId: cto.id,
			targetTediLabel: cto.name,
		},
		decision: {
			mode: "needs_approval",
			canAutoDispatch: false,
			reason: "speaker lacks approval authority",
		},
	});
	expect(message).toContain("Approve below to start");
	expect(message).not.toContain("delegating to CTO now");
});

it.each([
	"no_provider",
	"planner_declined",
	"validation_failed",
	"error",
] as const)(
	"does not promise a write or expose diagnostics after %s",
	(stage) => {
		const message = renderWriteDeclined(
			{ stage, detail: "private-diagnostic" },
			{ toolIntent: { appSlug: "globex", capability: "create_invoice" } },
		);
		expect(message).not.toMatch(
			/Confirm and I'll prepare it for approval|create_invoice|private-diagnostic/,
		);
	},
);

const assembleContext = vi.mocked(assembleHomeContext);
const planRoute = vi.mocked(planKernelRoute);

function mockContext(overrides: Partial<KernelContext> = {}) {
	assembleContext.mockResolvedValue({
		tedis: [],
		apps: [],
		workflows: [],
		workItems: [],
		facts: [],
		rationale: [],
		speaker: null,
		history: [],
		promptCharsEstimate: 1000,
		lastStepPromptTokens: 1,
		...overrides,
	});
}

function runTurn(
	content: string,
	overrides: Partial<
		Pick<KernelTurnInput, "organizationId" | "descopeUserId" | "onProgress">
	> = {},
) {
	return runKernel({
		db: {} as KernelTurnInput["db"],
		env: { DB: {} as D1Database, AI: {} as Ai, KERNEL_MODEL_REF: modelRef },
		organizationId: "org",
		content,
		...overrides,
	});
}

beforeEach(() => {
	vi.resetAllMocks();
	mockContext();
	vi.mocked(readOrgDispatchPolicyLayer).mockResolvedValue(null);
});

it("delivers the answer without exposing the planner's technical explanation", async () => {
	planRoute.mockImplementationOnce(async (args) => {
		args.onRationaleDelta?.("propose_tool_write tasks.create schema");
		args.onAnswerDelta?.("Here's the draft.");
		return {
			...answerRoute,
			answer: "Here's the draft.",
		} as PlanKernelRouteResult;
	});
	const onProgress = vi.fn();
	const result = await runTurn("Draft a short welcome here in chat.", {
		onProgress,
	});
	const progress = onProgress.mock.calls.map(([event]) => event);
	expect(progress.some((event) => event.rationaleDelta)).toBe(false);
	expect(
		progress.some((event) => event.answerDelta === "Here's the draft."),
	).toBe(true);
	expect(result?.assistantContent).toBe("Here's the draft.");
});

it("answers a roster request without invoking the planner or delegating", async () => {
	mockContext({ tedis: [cto] });

	const result = await runTurn("List active workers.");

	expect(result?.assistantContent).toContain(cto.name);
	expect(result?.delegation).toBeNull();
	expect(planRoute).not.toHaveBeenCalled();
});

it("carries the previous article URL into a tldr delegation", async () => {
	const url = "https://news.globex.example/article/predictions";
	mockContext({
		tedis: [cto],
		history: [
			{ role: "user", content: url },
			{ role: "assistant", content: "Would you like a summary?" },
		],
	});
	planRoute.mockResolvedValue({
		...delegationRoute,
		rationale: "Summarize the article from the previous message.",
	} as PlanKernelRouteResult);

	const result = await runTurn("tldr");

	const workOrder = result?.delegation?.workOrder;
	expect(workOrder?.traceExcerpts).toContain(`user: ${url}`);
	expect(workOrder?.toolGuidance?.join("\n")).toMatch(
		/browser_markdown.*before summarizing/,
	);
	expect(workOrder?.authorityEnvelope).toBeUndefined();
});

it("routes internal Work creation through the member's organization gateway", async () => {
	mockContext({
		apps: [
			{ slug: "tenant-provider", name: "Resource" },
			{
				slug: "tenant-unified",
				name: "Gateway",
				codeMode: true,
				capabilities: ["work_items.create"],
			},
		],
	});
	planRoute.mockResolvedValue({
		...answerRoute,
		routeKind: "propose_tool_write",
		toolIntent: {
			appSlug: "tenant-provider",
			capability: "work_items.create",
			connectionStatus: "unknown",
		},
	} as PlanKernelRouteResult);

	const result = await runTurn("Create an internal documentation Work item.", {
		organizationId: "org-member",
		descopeUserId: "member-1",
	});

	expect(result).toMatchObject({
		workWriteGateway: "tenant-unified",
		route: {
			routeKind: "propose_tool_write",
			toolIntent: {
				appSlug: "tenant-unified",
				capability: "work_items.create",
			},
		},
	});
	expect(assembleContext).toHaveBeenCalledWith(
		expect.anything(),
		"org-member",
		expect.objectContaining({ descopeUserId: "member-1" }),
	);
});
