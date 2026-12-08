import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";
import { osQuery } from "@/lib/os-query-options";
import {
	TediApprovalCard,
	tediApprovalHref,
} from "./workspace-chat-tedi-approval-card";

const api = vi.hoisted(() => ({ getById: vi.fn(), getProvenance: vi.fn() }));
vi.mock("@/lib/api", () => ({ osApi: { tediApprovals: api } }));

describe("tediApprovalHref", () => {
	it("links only to a web or in-app address, otherwise to the approvals list", () => {
		expect(tediApprovalHref("https://os.example.test/work/approvals/1")).toBe(
			"https://os.example.test/work/approvals/1",
		);
		expect(tediApprovalHref("/work/approvals/1")).toBe("/work/approvals/1");
		expect(tediApprovalHref("javascript:alert(1)")).toBe(
			"/work?tab=needs-you&type=approvals",
		);
		expect(tediApprovalHref("//evil.example")).toBe(
			"/work?tab=needs-you&type=approvals",
		);
		expect(tediApprovalHref(null)).toBe("/work?tab=needs-you&type=approvals");
	});
});

it("returns the Gmail draft link to the original card only after successful execution", async () => {
	const id = "10000000-0000-4000-8000-000000000001";
	const draftUrl = "https://mail.google.com/mail/u/0/#drafts/example";
	const detail = {
		actionType: "mcp.tool_call",
		resolvedBy: "user:requester",
		expiresAt: new Date(Date.now() + 60_000).toISOString(),
		review: { timeout: { expired: false } },
		payload: {
			initiatedByUserId: "requester",
			requestingAgent: { type: "tedi" },
			target: { providerId: "google-gmail", mcpToolName: "create_draft" },
			execution: { status: "running" },
		},
	};
	api.getById.mockResolvedValue({ ...detail, status: "pending" });
	api.getProvenance.mockResolvedValue({
		executionReceipts: {
			records: [
				{
					outcome: "succeeded",
					observedResult: { result: { id: "draft-id", viewUrl: draftUrl } },
				},
			],
		},
	});
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const host = document.createElement("div");
	const root = createRoot(host);
	const approvalKey = osQuery.tediApprovals.getById.key({ input: { id } });
	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<TediApprovalCard
						request={{
							approvalId: id,
							tediId: "tedi",
							tool: "google_gmail_tedix.create_draft",
							description: "Create a Gmail draft",
							url: "/work?tab=needs-you&type=approvals",
						}}
					/>
				</QueryClientProvider>,
			),
		);
		expect(host.textContent).toContain("Open approval");
		expect(api.getProvenance).not.toHaveBeenCalled();

		api.getById.mockResolvedValue({ ...detail, status: "approved" });
		await act(async () => client.invalidateQueries({ queryKey: approvalKey }));
		expect(api.getProvenance).not.toHaveBeenCalled();

		api.getById.mockResolvedValue({
			...detail,
			status: "approved",
			payload: { ...detail.payload, execution: { status: "executed" } },
		});
		await act(async () => client.invalidateQueries({ queryKey: approvalKey }));
		await vi.waitFor(() =>
			expect(host.querySelector(`a[href="${draftUrl}"]`)?.textContent).toBe(
				"Open Gmail draft",
			),
		);

		api.getById.mockResolvedValue({
			...detail,
			status: "approved",
			resolvedBy: "user:another-approver",
			payload: { ...detail.payload, execution: { status: "executed" } },
		});
		await act(async () => client.invalidateQueries({ queryKey: approvalKey }));
		await vi.waitFor(() => expect(host.textContent).toContain("Open approval"));
		expect(host.querySelector(`a[href="${draftUrl}"]`)).toBeNull();
	} finally {
		await act(async () => root.unmount());
		client.clear();
	}
});
