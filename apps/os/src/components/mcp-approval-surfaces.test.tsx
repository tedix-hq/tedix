import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ApprovalRequest } from "@tedix/api-contract/contracts/tedi-approvals";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, vi } from "vite-plus/test";
import { approvalRulesQueryOptions } from "@/lib/query-options/approvals";
import { workItemsAwaitingMyApprovalQueryOptions } from "@/lib/query-options/work-detail";
import {
	unreadListQueryOptions,
	unreadSummaryQueryOptions,
	workspaceChatApprovalsQueryOptions,
} from "@/lib/workspace-unread";
import { WORK_ITEMS } from "../../dev/local-fixtures/work";
import { runtimeApprovalItem } from "./approval-inbox-items";
import { ApprovalNotifications } from "./approval-notifications";
import { TooltipProvider } from "./kumo/tooltip";
import { UnreadNotices } from "./unread-notices";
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
vi.mock("@/lib/use-work-apps", async (original) => ({
	...(await original<typeof import("@/lib/use-work-apps")>()),
	useWorkApps: () => ({ apps: [] }),
}));
vi.mock("@/lib/use-deck-count", () => ({
	useDeckCount: () => ({ requests: [], work: [], factoryCount: 0 }),
}));
vi.mock("@/components/kumo/toast", () => ({ toast: { error: vi.fn() } }));

const sourceWork = "9267ea73-c374-4c50-8418-38cf342a4e9f";
const agent = "ac88b261-21fa-4017-8648-f7659a0c93e8";
const deletions = [
	{
		id: "c48c46b2-7db0-43ec-96ff-db99ca6c99f2",
		work: "34026472-8f05-492e-8ee9-fbc9cb4ecbb5",
		comment: "155e05e7-bf17-4c8a-969a-8b60d9f926be",
		button: "Approve",
		delegationRule: {
			eligible: false,
			rule: "undeclared_class",
			source: "tool declaration",
			reason: "The tool does not declare a write class and risk tier.",
		},
	},
	{
		id: "68282e1a-df2f-43aa-bb7b-b5da12b87c1f",
		work: "e19d75b2-a3a1-4bab-b5cc-2bed5b12ac45",
		comment: "88e303b3-c562-4774-b2ac-bfe4e84b7906",
		button: "Reject",
		delegationRule: {
			eligible: true,
			rule: "reversible_internal_write",
			source: "tool declaration",
			reason: "The tool is declared a bounded write inside this organization.",
		},
	},
] as const;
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
		expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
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

const deletionItems = deletions.map(({ id, work, comment, delegationRule }) =>
	approvalItem(id, `Delete comment — id: ${work}, commentId: ${comment}`, {
		appSlug: "work",
		toolId: "delete_comment",
		args: { id: work, commentId: comment },
		delegationRule,
		approvalReason: "A reason recorded before the delegation rule.",
	}),
);
const items = [
	...deletionItems,
	approvalItem("legacy", "Legacy request", {
		approvalReason: "A legacy review reason.",
		delegationRule: { ...deletions[1].delegationRule, source: "\u202E" },
	}),
];

async function renderApprovalSurface(
	view: ReactNode,
	seed?: (client: QueryClient) => void,
) {
	const host = document.body.appendChild(document.createElement("div"));
	const root = createRoot(host);
	const client = new QueryClient({
		defaultOptions: { queries: { enabled: false } },
	});
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	onTestFinished(async () => {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
		vi.unstubAllGlobals();
	});
	client.setQueryData(workspaceChatApprovalsQueryOptions().queryKey, {
		chats: [],
		partial: false,
	});
	seed?.(client);
	await act(async () =>
		root.render(
			<QueryClientProvider client={client}>
				<TooltipProvider>{view}</TooltipProvider>
			</QueryClientProvider>,
		),
	);
	return host;
}

async function openActivityApprovals() {
	const host = await renderApprovalSurface(<ApprovalNotifications />);
	const trigger = host.querySelector<HTMLButtonElement>(
		'button[aria-label^="Activity and approvals:"]',
	)!;
	await act(async () => trigger.click());
	const panel = document.querySelector("[data-approvals-popover]")!;
	await vi.waitFor(() => expect(panel.querySelector("button")).not.toBeNull());
	return panel;
}

function enabledButton(scope: Element, label: string) {
	return [...scope.querySelectorAll("button")].find(
		(button) => !button.disabled && button.textContent === label,
	)!;
}

it("counts no decision as an unread notice in Activity and Inbox", async () => {
	const host = await renderApprovalSurface(
		<>
			<ApprovalNotifications />
			<UnreadNotices />
		</>,
		(client) => {
			client.setQueryData(workItemsAwaitingMyApprovalQueryOptions().queryKey, {
				data: [],
				pagination: { total: 2, limit: 0, offset: 0, hasMore: true },
			});
			client.setQueryData(unreadSummaryQueryOptions().queryKey, {
				total: 0,
				partial: true,
				workspaces: [{ workspaceId: "ws", chat: 1, files: 0, total: 1 }],
			});
			client.setQueryData(unreadListQueryOptions().queryKey, {
				total: 0,
				partial: true,
				groups: [
					{
						workspaceId: "ws",
						workspaceName: "Launch",
						latestAt: "2026-12-15T10:00:00Z",
						items: [
							{
								id: "1",
								kind: "needs_decision",
								actorId: "agent",
								byAgent: true,
								occurredAt: "2026-12-15T10:00:00Z",
							},
						],
					},
				],
			});
		},
	);
	const trigger = host.querySelector<HTMLButtonElement>(
		'button[aria-label^="Activity and approvals:"]',
	)!;
	expect(trigger.getAttribute("aria-label")).toContain("2 need you");
	expect(trigger.getAttribute("aria-label")).not.toContain("unread");
	const inbox = host.querySelector('[aria-label="Unread notices"]')!;
	expect(inbox.textContent).toContain("No unread notices");
	expect(inbox.textContent).not.toMatch(/Launch|0 unread/);
});

it("offers accessible renewal for an expired saved approval in the Auto tab", async () => {
	const host = await renderApprovalSurface(
		<WorkApprovalsPage view="auto" />,
		(client) =>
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
			}),
	);
	const row = host.querySelector('ul[aria-label="Saved rules"] li')!;
	expect(row.textContent).toContain("Expired: matching requests");
	const renewal = row.querySelector('[role="group"][aria-label="Renew rule"]')!;
	expect(enabledButton(renewal, "Renew")).toBeDefined();
});

it("shows a load error with Retry, not the empty state, when approvals cannot be read", async () => {
	readState.failed = true;
	onTestFinished(() => {
		readState.failed = false;
	});
	const panel = await openActivityApprovals();
	expect(panel.textContent).toContain("Approvals could not be loaded");
	expect(panel.textContent).not.toContain("No approvals waiting");
	await act(async () => enabledButton(panel, "Try again").click());
	expect(retryReads).toHaveBeenCalledOnce();
});

it("opens Activity on a pending result and keeps ordinary unread notices separate", async () => {
	let client!: QueryClient;
	const { queryKey } = workItemsAwaitingMyApprovalQueryOptions();
	const item = {
		...WORK_ITEMS[0]!,
		handedInAt: "2026-12-15T10:00:00Z",
		latestAttempt: null,
	};
	const pending = {
		data: [item],
		pagination: { total: 1, limit: 50, offset: 0, hasMore: false },
	};
	const host = await renderApprovalSurface(
		<ApprovalNotifications />,
		(cache) => {
			client = cache;
			cache.setQueryData(queryKey, pending);
			cache.setQueryData(unreadSummaryQueryOptions().queryKey, {
				total: 2,
				workspaces: [],
			});
		},
	);
	const trigger = host.querySelector<HTMLButtonElement>(
		'button[aria-label^="Activity and approvals:"]',
	)!;
	expect(trigger.getAttribute("aria-label")).toBe(
		"Activity and approvals: 1 needs you, 2 unread notices",
	);
	await act(async () => trigger.click());
	const panel = document.querySelector("[data-approvals-popover]")!;
	const link = `a[href="/work/items/${item.id}"]`;
	await vi.waitFor(() => expect(panel.querySelectorAll(link)).toHaveLength(1));
	await act(async () => {
		client.setQueryData(queryKey, {
			data: [],
			pagination: { ...pending.pagination, total: 0 },
		});
	});
	await vi.waitFor(() => expect(panel.querySelector(link)).toBeNull());
	expect(trigger.getAttribute("aria-label")).toBe(
		"Activity and approvals: nothing needs you, 2 unread notices",
	);
});

it.each([
	["Activity popover", openActivityApprovals, false],
	["Work approvals", () => renderApprovalSurface(<WorkApprovalsPage />), true],
] as const)(
	"%s shows review context and keeps approve and reject scoped to each call",
	async (_, openSurface, page) => {
		decide.mockClear();
		const panel = await openSurface();
		const waiting = enabledButton(panel, "Waiting requests (3)");
		expect(waiting.getAttribute("aria-expanded")).toBe(String(page));
		if (!page) await act(async () => waiting.click());
		expect(panel.textContent).not.toMatch(
			/Approve all|Reject all|backing-user|Approver's tedi|A reason recorded before the delegation rule/,
		);
		expect(panel.textContent).toContain(`External agent ${agent}`);
		expect(panel.textContent).toContain(`Source Work: ${sourceWork}`);
		expect(panel.textContent).toContain(
			"Why review: A legacy review reason. Approval covers only this exact call",
		);
		expect(panel.textContent).toContain(
			"Recorded rule: reversible_internal_write. Source: tool declaration.",
		);
		expect(panel.textContent).toContain(
			"Not eligible for standing delegation.",
		);
		expect(panel.textContent).toContain(
			"Eligibility alone does not grant approval.",
		);

		for (const request of deletions) {
			const row = [...panel.querySelectorAll("li")].find((entry) =>
				entry.textContent?.includes(`Comment ${request.comment}`),
			)!;
			expect(row.textContent).toContain(`Target Work: ${request.work}`);
			expect(row.textContent).toContain(request.delegationRule.reason);
			await act(async () => enabledButton(row, request.button).click());
		}
		if (!page) {
			expect(decide.mock.calls).toEqual([
				[[deletionItems[0]], "approved"],
				[[deletionItems[1]], "rejected"],
			]);
			return;
		}
		// Refusing asks for a reason first, and nothing is decided until then.
		expect(decide).toHaveBeenCalledTimes(1);
		const dialog = document.querySelector('[role="alertdialog"]')!;
		const reason = dialog.querySelector("textarea")!;
		await act(async () => {
			Object.getOwnPropertyDescriptor(
				HTMLTextAreaElement.prototype,
				"value",
			)!.set!.call(reason, " Keep this comment ");
			reason.dispatchEvent(new Event("input", { bubbles: true }));
		});
		await act(async () => enabledButton(dialog, "Reject").click());
		expect(decide.mock.calls).toEqual([
			[[deletionItems[0]], "approved", undefined],
			[[deletionItems[1]], "rejected", "Keep this comment"],
		]);
	},
);
