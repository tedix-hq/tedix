import { describe, expect, it, vi } from "vite-plus/test";
import {
	buildAutoDelegationDispatcher,
	type AutoDelegationDispatchInput,
	type ChildEnqueue,
} from "./auto-dispatch";

const input: AutoDelegationDispatchInput = {
	homeRunId: "run-1",
	homeConversationId: "home:main",
	userMessageId: "run-1:input",
	content: "Have CPO review the roadmap.",
	delegatedTediId: "tedi-cpo",
	organizationId: "org-1",
	workOrder: {
		kind: "tedi.delegate",
		objective: "Review the roadmap.",
		outputContract: "Top 3 priorities.",
		status: "draft",
		authorityMode: "shadow",
		toolGuidance: [],
		boundaries: [],
		executionRequirement: {
			surface: "native",
			requiredCapabilities: ["repository_read"],
			fallbackSurface: "workstation",
			prohibitedSurfaces: [],
			satisfiable: true,
			reason: "bounded review",
		},
		sourceContent: "Have CPO review the roadmap.",
		targetTediId: "tedi-cpo",
		targetTediLabel: "CPO",
	},
};

function setupDispatch() {
	const enqueueChild = vi.fn<ChildEnqueue>(async () => ({
		runId: "runtime-child",
		conversationId: "agent:main:main",
		status: "queued",
	}));
	const recordFyi = vi.fn(async () => {});
	const dispatch = buildAutoDelegationDispatcher({
		enqueueChild,
		predictChildRunId: () => "predicted-child",
		recordFyi,
	});
	return { dispatch, enqueueChild, recordFyi };
}

describe("buildAutoDelegationDispatcher", () => {
	it("enqueues in the parent organization with a stable key, linked Work, and execution limits", async () => {
		const { dispatch, enqueueChild, recordFyi } = setupDispatch();
		const budget = {
			maxToolCalls: 10,
			maxTokens: 4000,
			maxUsd: 0.5,
			deadlineMs: 30_000,
		};
		const authorityEnvelope = {
			version: "earned-delegation.v1" as const,
			grantId: "grant-1",
			grantRevision: 4,
			decisionId: "decision-1",
			activityId: "invoice-read",
			activityVersion: 2,
			taskFamily: "globex.invoices.list",
			riskLevel: "low" as const,
			environment: "production",
			allowedToolIds: ["globex_tedix.list_invoices"],
			expiresAt: null,
		};
		const request: AutoDelegationDispatchInput = {
			...input,
			workItemId: "work-item-1",
			delegationDepth: 4,
			attachments: [
				{
					type: "image",
					fileName: "screen.png",
					mimeType: "image/png",
					content: "tedix-attachment:test",
				},
			],
			workOrder: {
				...input.workOrder,
				budget,
				authorityMode: "enforce",
				authorityEnvelope,
			},
		};

		const result = await dispatch(request);

		const call = enqueueChild.mock.calls[0]?.[0];
		expect(call).toMatchObject({
			tediId: "tedi-cpo",
			organizationId: "org-1",
			idempotencyKey: "run-1:auto:tedi-cpo",
			attachments: request.attachments,
			metadata: {
				homeRunId: "run-1",
				workItemId: "work-item-1",
				delegationWorkOrder: { workItemId: "work-item-1" },
				delegationDepth: 4,
				delegationAuthorityMode: "enforce",
				delegationAuthority: authorityEnvelope,
				delegationBudget: budget,
				delegationDeadlineMs: 30_000,
			},
		});
		expect(call?.content).toContain("Work Item: work-item-1");
		expect(call?.content).toContain("Output contract: Top 3 priorities.");
		expect(result).toMatchObject({
			childRunId: "runtime-child",
			childConversationId: "agent:main:main",
			status: "queued",
		});
		expect(recordFyi).toHaveBeenCalledWith(request, result);
	});

	it("preserves the full original request in the child prompt and stored handoff", async () => {
		const { dispatch, enqueueChild } = setupDispatch();
		const content = `${"Long scope. ".repeat(500)}Final acceptance.`;
		await dispatch({
			...input,
			content,
			workOrder: { ...input.workOrder, sourceContent: "Long scope…" },
		});

		expect(enqueueChild.mock.calls[0]?.[0]).toMatchObject({
			content: expect.stringContaining(content),
			metadata: {
				delegationWorkOrder: {
					sourceContent: expect.stringContaining(content),
				},
			},
		});
	});

	it("preserves the raw request when an older work order has empty handoff fields", async () => {
		const { dispatch, enqueueChild } = setupDispatch();
		await dispatch({
			...input,
			workOrder: {
				...input.workOrder,
				objective: "",
				outputContract: "",
				sourceContent: "",
			},
		});

		expect(enqueueChild.mock.calls[0]?.[0].content).toContain(
			`Source request:\n${input.content}`,
		);
	});

	it("applies a partial budget without imposing a deadline", async () => {
		const { dispatch, enqueueChild } = setupDispatch();
		const budget = { maxToolCalls: 5 };
		await dispatch({ ...input, workOrder: { ...input.workOrder, budget } });

		const metadata = enqueueChild.mock.calls[0]?.[0].metadata;
		expect(metadata?.delegationBudget).toEqual(budget);
		expect(metadata).not.toHaveProperty("delegationDeadlineMs");
	});

	it("returns the enqueue failure with the predicted child ID when no ID was assigned", async () => {
		const { dispatch, enqueueChild } = setupDispatch();
		enqueueChild.mockResolvedValueOnce({
			status: "failed",
			error: "tedi asleep",
		});

		await expect(dispatch(input)).resolves.toMatchObject({
			childRunId: "predicted-child",
			status: "failed",
			error: "tedi asleep",
		});
	});
});
