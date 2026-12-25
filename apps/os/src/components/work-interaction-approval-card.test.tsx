import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { WorkInteractionDecisionCard } from "./work-interaction-decision-card";
import { DeckHelpersContext } from "./deck-presentation-context";
import { workInteractionDetailQueryOptions } from "@/lib/query-options/work-operations";
import { osApi } from "@/lib/api";
vi.mock("@/components/kumo/toast", () => ({ toast: { success: vi.fn() } }));
vi.mock("@/lib/api", () => ({
	osApi: {
		workItems: { listEvidence: vi.fn(), previewEvidence: vi.fn() },
		learningFeedback: { model: vi.fn() },
		workScheduler: { listReady: vi.fn() },
		workAgentSessions: { attention: vi.fn(), listRequests: vi.fn() },
		workInteractions: {
			get: vi.fn(),
			listInbox: vi.fn(),
			respond: vi.fn().mockResolvedValue({}),
			cancel: vi.fn(),
		},
		decisionGraph: { getContext: vi.fn() },
	},
}));
let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;
afterEach(() => {
	act(() => root?.unmount());
	host?.remove();
	vi.clearAllMocks();
});
async function mount() {
	const client = new QueryClient({
		defaultOptions: {
			queries: { enabled: false, retry: false, staleTime: Infinity },
		},
	});
	client.setQueryData(workInteractionDetailQueryOptions("request").queryKey, {
		request: {
			id: "request",
			orgId: "11111111-1111-4111-8111-111111111111",
			workItemId: null,
			caseId: null,
			projectId: null,
			requestedFromType: "user",
			requestedFromId: "morgan",
			creatorId: "codex",
			creatorSessionId: null,
			state: "open",
			dueAt: null,
			expiresAt: null,
			resolvedAt: null,
			version: 1,
			kind: "question",
			subject: "Approve test login",
			prompt:
				"Exact test-only operation. This returns a non-delivered test-only link. Prepared args: target=viewer@example.com",
			requestedAt: new Date().toISOString(),
			creatorType: "external_agent",
			metadata: {
				approvalOperation: "tests_write.GenerateMagicLinkForTestUser",
				approvalTarget: "viewer@example.com",
				agentHarness: "codex",
				originChatId: "chat",
			},
		},
		effectiveState: "open",
		canRespond: true,
		canCancel: false,
		responses: { data: [], nextCursor: null, hasMore: false },
	});
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(async () =>
		root.render(
			<QueryClientProvider client={client}>
				<DeckHelpersContext.Provider value={{ menu: null, panel: null }}>
					<WorkInteractionDecisionCard requestId="request" />
				</DeckHelpersContext.Provider>
			</QueryClientProvider>,
		),
	);
}

it("binds approval to the exact stored operation and target", async () => {
	await mount();
	await act(async () =>
		[...host.querySelectorAll("button")]
			.find((b) => b.textContent === "Approve")!
			.click(),
	);
	expect(osApi.workInteractions.respond).toHaveBeenCalledWith(
		expect.objectContaining({
			requestId: "request",
			expectedRequestVersion: 1,
			responseKind: "answer",
			body: "Approve tests_write.GenerateMagicLinkForTestUser for viewer@example.com.",
			resolvesRequest: true,
		}),
	);
});

it("declines consent without approving the stored operation", async () => {
	await mount();
	await act(async () =>
		[...host.querySelectorAll("button")]
			.find((button) => button.textContent === "Decline")!
			.click(),
	);
	expect(osApi.workInteractions.respond).toHaveBeenCalledWith(
		expect.objectContaining({
			body: "Do not approve tests_write.GenerateMagicLinkForTestUser for viewer@example.com.",
			resolvesRequest: true,
			metadata: expect.objectContaining({
				decisionChoice: "reject",
				feedbackSignal: "rejected",
			}),
		}),
	);
});
