import type {
	WorkspaceUnreadList,
	WorkspaceUnreadSummary,
} from "@tedix/api-contract/schemas/workspace-unread";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { noteChatAsked } from "@/lib/workspace-toasts";
import { WorkspaceToasts } from "./workspace-toasts";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const state = vi.hoisted(() => ({
	summary: undefined as WorkspaceUnreadSummary | undefined,
	fetchQuery: vi.fn(),
	addToast: vi.fn(),
}));

vi.mock("@tanstack/react-query", () => ({
	useQuery: () => ({ data: state.summary }),
	useQueryClient: () => ({ fetchQuery: state.fetchQuery }),
}));
vi.mock("@tanstack/react-router", () => ({
	useRouter: () => ({ history: { push: vi.fn() } }),
	useRouterState: () => "/",
}));
vi.mock("@/components/kumo/toast", () => ({
	osToastManager: { add: state.addToast, close: vi.fn() },
}));
vi.mock("@/lib/workspace-unread", () => ({
	UNREAD_RECHECK_MS: 60_000,
	unreadListQueryOptions: () => ({}),
	unreadSummaryQueryOptions: () => ({}),
}));

afterEach(() => {
	vi.useRealTimers();
	localStorage.clear();
});

const WORKSPACE = "11111111-1111-4111-8111-111111111111";
const summaryWith = (chat: number): WorkspaceUnreadSummary => ({
	total: chat,
	workspaces: [{ workspaceId: WORKSPACE, chat, files: 0, total: chat }],
});
const reply = (id: string) => ({
	id,
	kind: "agent_reply" as const,
	byAgent: true,
	actorId: "agent",
	occurredAt: "2026-12-19T10:00:00.000Z",
	conversationId: "conversation",
});
const listWith = (ids: string[]): WorkspaceUnreadList =>
	({
		total: ids.length,
		groups: [
			{
				workspaceId: WORKSPACE,
				workspaceName: "Docs",
				items: ids.map(reply),
			},
		],
	}) as WorkspaceUnreadList;

it("announces a reply that arrives after the first unread list read failed", async () => {
	vi.useFakeTimers();
	noteChatAsked(WORKSPACE, "conversation");
	state.summary = summaryWith(1);
	state.fetchQuery.mockRejectedValueOnce(new Error("Request failed"));
	const root = createRoot(document.createElement("div"));
	await act(async () => root.render(<WorkspaceToasts />));
	expect(state.fetchQuery).toHaveBeenCalledTimes(1);

	// The new reply raises the counts; that read holds both rows.
	state.fetchQuery.mockResolvedValueOnce(listWith(["1", "2"]));
	state.summary = summaryWith(2);
	await act(async () => root.render(<WorkspaceToasts />));

	expect(state.addToast).toHaveBeenCalledTimes(1);
	expect(state.addToast.mock.calls[0]?.[0]).toMatchObject({
		title: "Docs: reply ready",
	});
	act(() => root.unmount());
});

it("retries a failed read while the counts stay the same, without announcing what was there", async () => {
	vi.useFakeTimers();
	state.addToast.mockClear();
	state.fetchQuery.mockReset();
	noteChatAsked(WORKSPACE, "conversation");
	state.summary = summaryWith(1);
	state.fetchQuery
		.mockRejectedValueOnce(new Error("Request failed"))
		.mockResolvedValueOnce(listWith([]))
		.mockResolvedValueOnce(listWith(["3"]));
	const root = createRoot(document.createElement("div"));
	await act(async () => root.render(<WorkspaceToasts />));
	await act(() => vi.advanceTimersByTimeAsync(5_000));
	expect(state.fetchQuery).toHaveBeenCalledTimes(2);
	expect(state.addToast).not.toHaveBeenCalled();

	state.summary = summaryWith(2);
	await act(async () => root.render(<WorkspaceToasts />));
	expect(state.addToast).toHaveBeenCalledTimes(1);
	act(() => root.unmount());
});
