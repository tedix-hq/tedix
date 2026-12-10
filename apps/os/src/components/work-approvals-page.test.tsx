import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";
import {
	approvalOutcome,
	filterApprovalItems,
	runtimeApprovalItem,
} from "@/components/approval-inbox";
import {
	operationalContextQueryOptions,
	approvalExecutionAttentionQueryOptions,
	clearableExpiredApprovalsQueryOptions,
	focusedApprovalQueryOptions,
	pendingApprovalsQueryOptions,
	pendingHomeDelegationsQueryOptions,
	tediNamesQueryOptions,
	workPendingApprovalsQueryOptions,
	workApprovalsQueryOptions,
} from "@/lib/os-query-options";
import { expiryLabel, WorkApprovalsPage } from "./work-approvals-page";

const HOUR = 3_600_000;

function runtimeRequest(
	index: number,
	expiresInHours: number,
): Parameters<typeof runtimeApprovalItem>[0] {
	const expiresAt = new Date(Date.now() + expiresInHours * HOUR).toISOString();
	return {
		id: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
		tediId: "example-tedi",
		orgId: "example-org",
		actionType: "home.tool_write",
		description: `Create work items — title: Example task ${index}`,
		payload: {
			kind: "home_tool_write",
			appSlug: "example-unified",
			toolName: "work.create_work_items",
			riskTier: "medium",
			conversationId: `home:os:example-${index}`,
			args: { title: `Example task ${index}`, projectId: "example-project" },
		},
		status: "pending",
		createdAt: new Date(Date.now() - HOUR).toISOString(),
		expiresAt,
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
			summary: `Create work items — title: Example task ${index}`,
			operatorQuestion: "Approve or reject this Home tool write.",
			timeout: {
				expired: expiresInHours < 0,
				terminalStatus: null,
				defaultDecision: null,
				reason: "",
			},
			evidenceRefs: [],
			interaction: null,
		},
	};
}

function pageClient(
	requests: unknown[],
	executions: unknown[] = [],
	homeRuns: unknown[] = [],
) {
	const client = new QueryClient();
	client.setQueryData<unknown>(operationalContextQueryOptions().queryKey, {
		authority: { role: "owner", permissions: ["os:approve", "tedis:update"] },
	});
	client.setQueryData<unknown>(pendingApprovalsQueryOptions().queryKey, {
		data: requests,
		pagination: {
			limit: 100,
			offset: 0,
			total: requests.length,
			hasMore: false,
		},
	});
	client.setQueryData<unknown>(pendingHomeDelegationsQueryOptions().queryKey, {
		runSet: { runs: homeRuns, approvalMirrors: {} },
	});
	client.setQueryData<unknown>(workPendingApprovalsQueryOptions().queryKey, {
		data: [],
	});
	client.setQueryData<unknown>(tediNamesQueryOptions().queryKey, {
		data: [{ id: "example-tedi", name: "Example tedi" }],
	});
	client.setQueryData<unknown>(
		approvalExecutionAttentionQueryOptions().queryKey,
		{
			data: executions,
			pagination: {
				limit: 50,
				offset: 0,
				total: executions.length,
				hasMore: false,
			},
		},
	);
	return client;
}

function renderPage(
	requests: unknown[],
	executions: unknown[] = [],
	homeRuns: unknown[] = [],
	filter?: { tedi?: string; tool?: string },
) {
	const client = pageClient(requests, executions, homeRuns);
	const html = renderToStaticMarkup(
		<QueryClientProvider client={client}>
			<WorkApprovalsPage filter={filter} />
		</QueryClientProvider>,
	);
	client.clear();
	return html;
}

describe("Approvals page", () => {
	it("shows decision state before distinct recorded actions on the same long task", async () => {
		const client = pageClient([]);
		client.setDefaultOptions({ queries: { enabled: false } });
		const title =
			"Review the supplier shortlist and all supporting documents before the next quarterly purchasing meeting";
		client.setQueryData<unknown>(workApprovalsQueryOptions().queryKey, {
			data: ["agent.create", "resource.grant"].map((action, index) => ({
				proposal: {
					id: `proposal-${index}`,
					action,
					authorityKey: "work.start",
					requestRationale: "The next step needs approval.",
				},
				effectiveStatus: "approved",
				canDecide: false,
				workItem: { id: "same-task", title },
			})),
			hasMore: false,
		});
		const host = document.createElement("div");
		document.body.append(host);
		const root = createRoot(host);
		try {
			await act(async () =>
				root.render(
					<QueryClientProvider client={client}>
						<WorkApprovalsPage />
					</QueryClientProvider>,
				),
			);
			await act(async () => {
				const history = Array.from(
					host.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
				).find((tab) => tab.textContent === "History")!;
				history.click();
			});
			const rows = host.querySelectorAll(
				'[aria-labelledby="work-start-history-title"] li',
			);
			expect(rows).toHaveLength(2);
			for (const [index, action] of [
				"Agent create",
				"Resource grant",
			].entries()) {
				expect(rows[index]?.textContent?.startsWith(`Approved${action}`)).toBe(
					true,
				);
				expect(rows[index]?.querySelector("a")?.textContent).toBe(title);
				expect(rows[index]?.querySelector("a")?.getAttribute("href")).toBe(
					"/work/items/same-task",
				);
				expect(rows[index]?.textContent).toContain(
					"The next step needs approval.",
				);
			}
		} finally {
			await act(async () => root.unmount());
			host.remove();
			client.clear();
		}
	});

	it("shows every waiting request as its own card with a matching count", () => {
		const requests = Array.from({ length: 25 }, (_, index) =>
			runtimeRequest(index, 25 - index),
		);
		const html = renderPage(requests);
		expect(html.match(/data-approval-card=""/g)).toHaveLength(25);
		expect(html).toContain("25 waiting");
		for (let index = 0; index < 25; index += 1)
			expect(html).toContain(`Title: Example task ${index}`);
		// Soonest expiry first: task 24 expires in 1 h, task 0 in 25 h.
		expect(html.indexOf("Example task 24")).toBeLessThan(
			html.indexOf("Example task 0<"),
		);
	});

	describe("filtering by tedi and tool", () => {
		const low = (index: number, hours: number) => {
			const request = runtimeRequest(index, hours);
			return {
				...request,
				payload: { ...request.payload, riskTier: "low" },
			};
		};
		const other = (index: number) => ({
			...low(index, 10),
			tediId: "other-tedi",
			actionType: "other.action",
		});
		const requests = [low(1, 10), low(2, 11), low(3, 12), other(4), other(5)];
		const items = requests.map((request) =>
			runtimeApprovalItem(request, {
				"example-tedi": "Example tedi",
				"other-tedi": "Other tedi",
			}),
		);

		it("keeps only rows that match every chosen filter", () => {
			const ids = (filter: { tedi?: string; tool?: string }) =>
				filterApprovalItems(items, filter).map((item) => item.key);
			expect(ids({})).toHaveLength(5);
			expect(ids({ tedi: "other-tedi" })).toEqual([
				items[3]!.key,
				items[4]!.key,
			]);
			expect(ids({ tool: "home.tool_write" })).toHaveLength(3);
			expect(ids({ tedi: "other-tedi", tool: "home.tool_write" })).toEqual([]);
		});

		it("scopes Approve all recommended to the filtered rows and names the filter", () => {
			const text = (html: string) => html.replace(/<!-- -->/g, "");
			const all = text(renderPage(requests));
			expect(all).toContain("Approve 5 recommended");
			const html = text(
				renderPage(requests, [], [], { tool: "home.tool_write" }),
			);
			expect(html).toContain("Approve 3 recommended");
			expect(html).toContain("for home.tool_write");
			expect(html.match(/data-approval-card=""/g)).toHaveLength(3);
			expect(html).not.toContain("Approve 5 recommended");
		});

		it("says so when the filter matches nothing", () => {
			const html = renderPage(requests, [], [], {
				tedi: "other-tedi",
				tool: "home.tool_write",
			});
			expect(html).toContain("No waiting requests match");
			expect(html).not.toContain('data-approval-card=""');
			expect(html).not.toContain("recommended");
		});
	});

	it("speaks plain English with one-tap decisions", () => {
		const html = renderPage([runtimeRequest(1, 20)]);
		expect(html).toContain("Create work items");
		expect(html).toContain("Asked by Example tedi in Example");
		expect(html).toContain("expires in 20h");
		expect(html).toContain(">Approve<");
		expect(html).toContain(">Reject<");
		expect(html).toContain("Ask the tedi");
		for (const jargon of [
			"Decide for me",
			"Choose veto",
			"Remove from review",
			"Review selected requests",
			"hard dependency graph",
			"of 25 selected",
			"technical details",
		])
			expect(html).not.toContain(jargon);
	});

	it("keeps expired requests out of the waiting list with a clear action", () => {
		const client = pageClient([runtimeRequest(1, 5)]);
		client.setQueryData(clearableExpiredApprovalsQueryOptions().queryKey, {
			data: [{ ...runtimeRequest(2, -30), status: "expired" }],
			pagination: { limit: 100, offset: 0, total: 1, hasMore: false },
		});
		const html = renderToStaticMarkup(
			<QueryClientProvider client={client}>
				<WorkApprovalsPage />
			</QueryClientProvider>,
		);
		client.clear();
		expect(html.match(/data-approval-card=""/g)).toHaveLength(1);
		expect(html).toContain("1 waiting");
		expect(html).toContain("Expired · 1");
		expect(html).toContain("Clear expired");
	});

	it("opens a runner enrollment approval outside the current inbox page", () => {
		const base = runtimeRequest(3, 5);
		const summary = "Enroll this runner in Example";
		const request = {
			...base,
			actionType: "mcp.tool_call",
			description: summary,
			payload: {
				kind: "mcp_tool_call",
				target: {
					transport: "rpc",
					endpoint: "externalAgentIdentity/createPrincipal",
				},
				args: { key: "example-runner" },
			},
			review: { ...base.review, summary },
		};
		const client = pageClient([]);
		client.setQueryData(focusedApprovalQueryOptions(request.id).queryKey, {
			data: [request],
			pagination: { limit: 1, offset: 0, total: 1, hasMore: false },
		});
		const html = renderToStaticMarkup(
			<QueryClientProvider client={client}>
				<WorkApprovalsPage focusApprovalId={request.id} />
			</QueryClientProvider>,
		);
		client.clear();
		expect(html).toContain('data-focused-approval="true"');
		expect(html).toContain(summary);
		expect(html).toContain(">Approve</");
		expect(html).toContain(">Reject</");
	});
});

describe("expiryLabel", () => {
	it("reads as a countdown, then as past", () => {
		const now = new Date("2026-10-25T22:00:00Z");
		expect(expiryLabel("2026-10-26T18:00:00Z", now)).toBe("expires in 20h");
		expect(expiryLabel("2026-10-25T19:00:00Z", now)).toBe("expired 3h ago");
		expect(expiryLabel("2026-11-24T22:00:00Z", now)).toBe("expires Nov 24");
	});
});

describe("runtimeApprovalItem", () => {
	it("does not name the approver's own tedi as the asker of an agent's request", () => {
		const request = runtimeRequest(3, 4);
		const tediNames = { [request.tediId]: "Aaron" };
		const asItem = (payload: Record<string, unknown>) =>
			runtimeApprovalItem(
				{ ...request, payload } as Parameters<typeof runtimeApprovalItem>[0],
				tediNames,
			);
		expect(asItem({ kind: "mcp_tool_call" }).tedi?.name).toBe("Aaron");
		expect(
			asItem({
				kind: "mcp_tool_call",
				requestingAgent: { principalId: "fictional-runner" },
			}).tedi,
		).toBeNull();
	});
});

describe("approvalOutcome", () => {
	it("says what happened and what happens next", () => {
		const item = runtimeApprovalItem(
			runtimeRequest(3, 4) as Parameters<typeof runtimeApprovalItem>[0],
			{},
		);
		expect(approvalOutcome([item], "approved").message).toBe(
			"Approved: Create work items. The change runs now.",
		);
		expect(approvalOutcome([item, item], "rejected").message).toBe(
			"Rejected: 2 requests: Create work items. Nothing ran.",
		);
	});
	it("reports how an approved tool call ran, from the resolved request", () => {
		const request = runtimeRequest(5, 4);
		const item = runtimeApprovalItem(
			{
				...request,
				actionType: "mcp.tool_call",
				description: "Delete descope aih mcp client",
				payload: {
					kind: "mcp_tool_call",
					appSlug: "example-unified",
					toolId: "tedix__delete_descope_aih_mcp_client",
					args: { id: "TPA-1" },
				},
				review: { ...request.review, summary: "Delete descope aih mcp client" },
			} as Parameters<typeof runtimeApprovalItem>[0],
			{},
		);
		expect(item.afterApprove).toBe("It runs once now.");
		expect(approvalOutcome([item], "approved").message).toBe(
			"Approved: Delete descope aih mcp client. It runs once now.",
		);
		expect(
			approvalOutcome([item], "approved", [
				{ status: "executed", startedAt: "x", summary: "Client deleted" },
			]).message,
		).toBe("Done: Delete descope aih mcp client. Client deleted.");
		expect(
			approvalOutcome([item, item], "approved", [
				{ status: "executed", startedAt: "x" },
				{
					status: "failed",
					startedAt: "x",
					error: "Provider tool call failed (transport)",
					retryable: true,
				},
			]).message,
		).toBe(
			"Failed: 1 of 2 requests: Delete descope aih mcp client. Provider tool call failed (transport). Try again from Activity.",
		);
		expect(
			approvalOutcome([item], "approved", [
				{
					status: "failed",
					startedAt: "x",
					error: "insufficient_scope: platform:admin",
					retryable: false,
				},
			]).message,
		).toBe(
			"Failed: Delete descope aih mcp client. insufficient_scope: platform:admin. Request a new approval.",
		);
	});
});

it("shows an approved failure with Retry on the default tab, and a queued call without Retry", () => {
	const base = {
		...runtimeRequest(1, 20),
		status: "approved",
		actionType: "mcp.tool_call",
	};
	const html = renderPage(
		[],
		[
			{
				...base,
				id: "failed-call",
				payload: {
					kind: "mcp_tool_call",
					execution: {
						status: "failed",
						error: "The connection is unavailable",
						retryable: true,
					},
				},
			},
			{
				...base,
				id: "queued-call",
				payload: {
					kind: "mcp_tool_call",
					execution: {
						status: "queued",
						nextAttemptAt: new Date(Date.now() + 60_000).toISOString(),
					},
				},
			},
		],
	);
	expect(html).toContain(">Failed<");
	expect(html).toContain("The connection is unavailable");
	expect(html.match(/>Retry</g)).toHaveLength(1);
	expect(html).toContain(">Queued<");
	expect(html).toContain("Tedix will retry automatically");
});

describe("a delegation decision that is being recorded", () => {
	function heldRun(metadata: Record<string, unknown> = {}) {
		return {
			id: "held-run",
			conversationId: "home:os:held",
			status: "requires_approval",
			childRunId: null,
			createdAt: new Date(Date.now() - HOUR).toISOString(),
			updatedAt: new Date(Date.now() - HOUR).toISOString(),
			metadata: {
				homeDelegation: {
					decision: { mode: "needs_approval" },
					workOrder: {
						targetTediId: "example-tedi",
						targetTediLabel: "Example tedi",
						objective: "Accept the proof Work",
					},
					expiresAt: new Date(Date.now() + 5 * HOUR).toISOString(),
				},
				...metadata,
			},
		};
	}
	const claim = (claimedAt: string) => ({
		homeDelegationResolutionClaim: {
			phase: "resolving",
			claimId: "claim-1",
			claimedAt,
			approvalEventId: "event-1",
			approvalResolvedAt: claimedAt,
		},
	});

	it("shows plain Approve and Reject when nothing is being recorded", () => {
		const html = renderPage([], [], [heldRun()]);
		expect(html).toContain(">Approve<");
		expect(html).toContain(">Reject<");
	});

	it("shows a fresh claim as being recorded with Retry, never dead buttons", () => {
		const html = renderPage([], [], [heldRun(claim(new Date().toISOString()))]);
		expect(html).toContain('data-approval-resolution="recording"');
		expect(html).toContain("Being recorded…");
		expect(html).toContain(">Retry<");
		expect(html).not.toContain(">Approve<");
		expect(html).not.toContain(">Reject<");
	});

	it("offers only the recorded decision when a cut-off resolver recorded one", () => {
		const html = renderPage(
			[],
			[],
			[
				heldRun({
					...claim(new Date(Date.now() - HOUR).toISOString()),
					homeDelegationResolutionRecovery: { recordedDecision: "approve" },
				}),
			],
		);
		expect(html).toContain("Finish approval");
		expect(html).not.toContain(">Reject<");
		expect(html).not.toContain(">Approve<");
	});

	it("offers both decisions again when a stale claim recorded nothing", () => {
		const html = renderPage(
			[],
			[],
			[
				heldRun({
					...claim(new Date(Date.now() - HOUR).toISOString()),
					homeDelegationResolutionRecovery: { recordedDecision: null },
				}),
			],
		);
		expect(html).toContain(">Approve<");
		expect(html).toContain(">Reject<");
		expect(html).not.toContain("Being recorded");
	});
});

it("offers Dismiss instead of a Retry the server refuses", () => {
	const base = {
		...runtimeRequest(1, 20),
		status: "approved",
		actionType: "mcp.tool_call",
	};
	const html = renderPage(
		[],
		[
			{
				...base,
				id: "consumed-call",
				payload: {
					kind: "mcp_tool_call",
					appSlug: "example-unified",
					consumedAt: new Date(Date.now() - 2 * HOUR).toISOString(),
					execution: {
						status: "running",
						startedAt: new Date(Date.now() - 2 * HOUR).toISOString(),
					},
				},
			},
			{
				...base,
				id: "requester-call",
				payload: {
					kind: "mcp_tool_call",
					appSlug: "example-unified",
					execution: {
						status: "failed",
						startedAt: new Date(Date.now() - HOUR).toISOString(),
						retryable: true,
						error:
							"The requester must retry with a verified connections.execute grant; no provider call was made",
					},
				},
			},
		],
	);
	expect(html).not.toContain(">Retry<");
	expect(html.match(/>Dismiss</g)).toHaveLength(2);
	expect(html).toContain(">Outcome unknown<");
	expect(html).toContain("Tedix will not run it again");
	expect(html).toContain("Example tedi has to send this again");
});

it("offers Stop for a queued continuation", () => {
	const html = renderPage(
		[],
		[
			{
				...runtimeRequest(1, 20),
				status: "approved",
				actionType: "mcp.tool_call",
				payload: {
					kind: "mcp_tool_call",
					appSlug: "example-unified",
					execution: {
						status: "queued",
						startedAt: new Date(Date.now() - HOUR).toISOString(),
						nextAttemptAt: new Date(Date.now() + HOUR).toISOString(),
					},
				},
			},
		],
	);
	expect(html).toContain(">Stop<");
	expect(html).not.toContain(">Dismiss<");
});
