import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ApprovalRequest } from "@tedix/api-contract/contracts/tedi-approvals";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { approvalRulesQueryOptions } from "@/lib/query-options/approvals";
import { collapseIdenticalItems } from "./approval-inbox-filters";
import { runtimeApprovalItem } from "./approval-inbox-items";
import { ApprovalNotifications } from "./approval-notifications";
import { TooltipProvider } from "./kumo/tooltip";
import { WorkApprovalsPage } from "./work-approvals";

const decide = vi.hoisted(() => vi.fn(async () => null));
const retryReads = vi.hoisted(() => vi.fn());
const readState = vi.hoisted(() => ({ failed: false }));

vi.mock("./approval-inbox", () => ({
	useApprovalInbox: () => ({
		items: readState.failed ? [] : items,
		workStartPending: [],
		expired: [],
		tediNames: {},
		count: readState.failed ? 0 : items.length,
		canDecide: true,
		isPending: () => false,
		decide,
		readError: readState.failed ? new Error("reads failed") : null,
		readRetrying: false,
		retryReads,
	}),
}));
vi.mock("@/lib/use-needs-you", async (original) => ({
	...(await original<typeof import("@/lib/use-needs-you")>()),
	useNeedsYou: () => ({
		count: readState.failed ? 0 : 2,
		ready: true,
		more: false,
	}),
}));
vi.mock("@/lib/workspace-unread", async (original) => ({
	...(await original<typeof import("@/lib/workspace-unread")>()),
	useUnreadTotal: () => 0,
}));
vi.mock("@/components/kumo/toast", () => ({ toast: { error: vi.fn() } }));

const sourceWork = "9267ea73-c374-4c50-8418-38cf342a4e9f";
const agent = "ac88b261-21fa-4017-8648-f7659a0c93e8";
const deletions = [
	{
		id: "c48c46b2-7db0-43ec-96ff-db99ca6c99f2",
		work: "34026472-8f05-492e-8ee9-fbc9cb4ecbb5",
		comment: "155e05e7-bf17-4c8a-969a-8b60d9f926be",
	},
	{
		id: "68282e1a-df2f-43aa-bb7b-b5da12b87c1f",
		work: "e19d75b2-a3a1-4bab-b5cc-2bed5b12ac45",
		comment: "88e303b3-c562-4774-b2ac-bfe4e84b7906",
	},
];
function approvalItem(
	id: string,
	description: string,
	payload: Record<string, unknown>,
) {
	const row: ApprovalRequest = {
		id,
		tediId: "anchor",
		orgId: "org",
		actionType: "mcp.tool_call",
		description,
		payload: {
			kind: "mcp_tool_call",
			requestingAgent: { principalId: agent },
			initiatedByUserId: "backing-user",
			workItemId: sourceWork,
			...payload,
		},
		status: "pending",
		createdAt: "2026-12-15T10:00:00Z",
		expiresAt: "2026-12-16T10:00:00Z",
		resolvedAt: null,
		resolvedBy: null,
		resolution: null,
		workflowId: null,
		review: {
			intent: "tool_write",
			state: "requires_decision",
			decisionMode: "approve_or_reject",
			outcome: null,
			safetyDefault: "deny_on_timeout",
			summary: description,
			operatorQuestion: "",
			timeout: {
				expired: false,
				terminalStatus: null,
				defaultDecision: null,
				reason: "",
			},
			evidenceRefs: [],
			interaction: null,
		},
	};
	return runtimeApprovalItem(row, { anchor: "Approver's tedi" });
}

const ruleFixtures = [
	{
		eligible: false,
		rule: "undeclared_class",
		source: "tool declaration",
		reason: "The tool does not declare a write class and risk tier.",
	},
	{
		eligible: false,
		rule: "identity",
		source: "tool endpoint",
		reason: "This call creates an agent identity and credential.",
	},
	{
		eligible: true,
		rule: "reversible_internal_write",
		source: "tool declaration",
		reason: "The tool is declared a bounded write inside this organization.",
	},
];

const items = [
	...deletions.map(({ id, work, comment }) =>
		approvalItem(id, `Delete comment — id: ${work}, commentId: ${comment}`, {
			appSlug: "work",
			toolId: "delete_comment",
			target: { transport: "rpc", endpoint: "workItems/deleteComment" },
			args: { id: work, commentId: comment },
		}),
	),
	...ruleFixtures.map((delegationRule) =>
		approvalItem(delegationRule.rule, delegationRule.rule, {
			delegationRule,
			approvalReason: "A reason recorded before the delegation rule.",
		}),
	),
	approvalItem("legacy", "Legacy request", {
		approvalReason: "A legacy review reason.",
		delegationRule: { ...ruleFixtures[2], source: "\u202E" },
	}),
];

it("keeps independently filed MCP approvals separate even for the same inputs", () => {
	const [item] = items;
	const another = { ...item!, key: "another-approval" };
	expect(collapseIdenticalItems([item!, another])).toEqual([[item], [another]]);
});

it("offers renewal for an expired saved approval in the Auto tab", async () => {
	const host = document.body.appendChild(document.createElement("div"));
	const root = createRoot(host);
	const client = new QueryClient({
		defaultOptions: { queries: { enabled: false } },
	});
	client.setQueryData(approvalRulesQueryOptions().queryKey, {
		items: [
			{
				id: "saved-approval",
				organizationId: "org",
				actionKind: "report.refresh",
				subject: "runtime",
				riskLevel: null,
				authorityKey: null,
				approverType: null,
				approverId: null,
				toolSlug: null,
				verb: null,
				decision: "approve",
				enabled: true,
				createdByKind: "user",
				createdById: "approver",
				createdAt: "2026-01-01T10:00:00Z",
				disabledAt: null,
				expiresAt: "2026-01-02T10:00:00Z",
				lastUsedAt: null,
			},
		],
	});
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<TooltipProvider>
						<WorkApprovalsPage view="auto" />
					</TooltipProvider>
				</QueryClientProvider>,
			);
		});
		const row = host.querySelector('ul[aria-label="Saved rules"] li');
		expect(row?.textContent).toContain("Expired: matching requests");
		expect(
			row?.querySelector('[role="group"][aria-label="Renew rule"] button'),
		).not.toBeNull();
	} finally {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
		vi.unstubAllGlobals();
	}
});

it("shows a load error with Retry, not the empty state, when approvals cannot be read", async () => {
	readState.failed = true;
	retryReads.mockClear();
	const host = document.body.appendChild(document.createElement("div"));
	const root = createRoot(host);
	const client = new QueryClient({
		defaultOptions: { queries: { enabled: false } },
	});
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<TooltipProvider>
						<ApprovalNotifications />
					</TooltipProvider>
				</QueryClientProvider>,
			);
		});
		await act(async () => host.querySelector("button")?.click());
		const panel = document.querySelector("[data-approvals-popover]")!;
		expect(panel.textContent).toContain("Approvals could not be loaded");
		expect(panel.textContent).not.toContain("No approvals waiting");
		const retry = Array.from(panel.querySelectorAll("button")).find(
			(entry) => entry.textContent === "Retry",
		)!;
		await act(async () => retry.click());
		expect(retryReads).toHaveBeenCalledTimes(1);
	} finally {
		readState.failed = false;
		await act(async () => root.unmount());
		client.clear();
		host.remove();
		vi.unstubAllGlobals();
	}
});

it.each([
	["Activity popover", <ApprovalNotifications />],
	["Work approvals", <WorkApprovalsPage />],
] as const)(
	"%s shows recorded review rules, keeps legacy fallback, and decides calls separately",
	async (surface, view) => {
		decide.mockClear();
		expect(items[0]?.title).toBe(items[1]?.title);
		expect(items[0]?.details).toEqual(items[1]?.details);
		const host = document.body.appendChild(document.createElement("div"));
		const root = createRoot(host);
		const client = new QueryClient({
			defaultOptions: { queries: { enabled: false } },
		});
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		try {
			await act(async () => {
				root.render(
					<QueryClientProvider client={client}>
						<TooltipProvider>{view}</TooltipProvider>
					</QueryClientProvider>,
				);
			});
			if (surface === "Activity popover") {
				await act(async () => host.querySelector("button")?.click());
			}
			const panel =
				surface === "Activity popover"
					? document.querySelector("[data-approvals-popover]")!
					: host;
			expect(panel.textContent).not.toMatch(
				/identical|Approve all|Reject all|backing-user|Approver's tedi/,
			);
			const reviewText = [...panel.querySelectorAll("p")]
				.map((line) => line.textContent ?? "")
				.filter((text) => text.startsWith("Why review:"));
			for (const { reason, rule, source, eligible } of ruleFixtures) {
				const text = reviewText.find((line) => line.includes(reason));
				expect(text).toContain(`Recorded rule: ${rule}. Source: ${source}.`);
				expect(text).toContain(
					eligible
						? "Eligibility alone does not grant approval."
						: "Not eligible for standing delegation.",
				);
			}
			expect(panel.textContent).not.toContain(
				"A reason recorded before the delegation rule.",
			);
			expect(
				reviewText.find((line) => line.includes("A legacy review reason.")),
			).toBe(
				"Why review: A legacy review reason. Approval covers only this exact call with the submitted inputs.",
			);
			for (const [index, request] of deletions.entries()) {
				const row = Array.from(panel.querySelectorAll("li")).find((entry) =>
					entry.textContent?.includes(`Comment ${request.comment}`),
				)!;
				expect(row.textContent).toContain(`External agent ${agent}`);
				expect(row.textContent).toContain(`Source Work: ${sourceWork}`);
				expect(row.textContent).toContain(`Target Work: ${request.work}`);
				expect(row.textContent).toContain(
					"Why review: Tedix paused this comment deletion for review. Approval covers only this exact call with the submitted inputs.",
				);
				const label = index === 0 ? "Approve" : "Reject";
				const button = Array.from(row.querySelectorAll("button")).find(
					(entry) => entry.textContent === label,
				)!;
				await act(async () => button.click());
				expect(decide).toHaveBeenNthCalledWith(
					index + 1,
					[items[index]],
					index === 0 ? "approved" : "rejected",
				);
			}
			expect(decide).toHaveBeenCalledTimes(2);
		} finally {
			await act(async () => root.unmount());
			client.clear();
			host.remove();
			vi.unstubAllGlobals();
		}
	},
);
