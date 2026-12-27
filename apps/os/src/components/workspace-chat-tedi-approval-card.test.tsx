import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import {
	TediApprovalCard,
	tediApprovalHref,
} from "./workspace-chat-tedi-approval-card";

const reads = vi.hoisted(() => ({ getById: vi.fn(), getProvenance: vi.fn() }));
vi.mock("@/lib/api", () => ({ osApi: { tediApprovals: reads } }));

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

it.each([
	{
		endpoint: "getById",
		loading: "Loading approval…",
		error: "Could not load approval.",
	},
	{
		endpoint: "getProvenance",
		loading: "Loading Gmail draft link…",
		error: "Could not load the Gmail draft link.",
	},
] as const)(
	"keeps the card visible and retries a failed $endpoint read",
	async ({ endpoint, loading, error }) => {
		vi.resetAllMocks();
		const checkingDraft = endpoint === "getProvenance";
		reads.getById.mockResolvedValue({
			status: checkingDraft ? "approved" : "pending",
			actionType: "mcp.tool_call",
			expiresAt: new Date(Date.now() + 60_000).toISOString(),
			payload: {
				target: { providerId: "google-gmail", mcpToolName: "create_draft" },
				execution: { status: "executed" },
			},
			review: { timeout: { expired: false } },
		});
		reads.getProvenance.mockResolvedValue({
			executionReceipts: { records: [] },
		});
		const failedRead = reads[endpoint];
		const initialRead = Promise.withResolvers<never>();
		failedRead.mockReturnValueOnce(initialRead.promise);
		const client = new QueryClient({
			defaultOptions: { queries: { retry: false } },
		});
		const host = document.createElement("div");
		document.body.append(host);
		const root = createRoot(host);
		try {
			await act(async () => {
				root.render(
					<QueryClientProvider client={client}>
						<TediApprovalCard
							request={{
								approvalId: "approval-1",
								tediId: "tedi-1",
								tool: "google_gmail.create_draft",
								description: "Save a follow-up draft.",
								url: null,
							}}
						/>
					</QueryClientProvider>,
				);
			});
			const status = host.querySelector(
				'[data-testid="workspace-chat-tedi-approval"] [role="status"]',
			);
			const skeletonSelector = '[data-slot="skeleton"][role="status"]';
			await vi.waitFor(() =>
				expect(
					host.querySelector(skeletonSelector)?.getAttribute("aria-label"),
				).toBe(loading),
			);
			expect(host.textContent).not.toContain(loading);
			await act(async () =>
				initialRead.reject(new Error("Service unavailable")),
			);
			await vi.waitFor(() => expect(status?.textContent).toContain(error));
			const retry = status?.querySelector("button");
			expect(retry?.textContent).toBe("Try again");
			expect(host.querySelector("a")?.textContent).toBe("Open approval");
			await act(async () => retry?.click());
			await vi.waitFor(() => expect(status?.textContent).toBe(""));
			expect(failedRead).toHaveBeenCalledTimes(2);
			expect(
				reads[checkingDraft ? "getById" : "getProvenance"],
			).toHaveBeenCalledTimes(checkingDraft ? 1 : 0);
		} finally {
			await act(async () => root.unmount());
			client.clear();
			host.remove();
		}
	},
);
