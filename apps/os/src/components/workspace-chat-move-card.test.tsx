import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { WorkspaceMoveProposalCard } from "./workspace-chat-move-card";

const conversations = vi.hoisted(() => ({
	moveTargets: vi.fn(),
	redirect: vi.fn(),
	move: vi.fn(),
	declineMove: vi.fn(),
}));
const navigate = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api", () => ({ osApi: { osWorkspaces: { conversations } } }));
vi.mock("@tanstack/react-router", async (original) => ({
	...(await original<typeof import("@tanstack/react-router")>()),
	useNavigate: () => navigate,
}));

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

// Moving the chat that shows the card instead would expose the wrong chat.
it("moves the chat the card names and stays in this one", async () => {
	const notice = "Members of the destination workspace will see this chat.";
	conversations.moveTargets.mockResolvedValue({
		items: [{ id: "ws-eng", name: "Engineering", visibilityNotice: notice }],
	});
	conversations.redirect.mockResolvedValue({ destination: null });
	conversations.move.mockResolvedValue({
		destination: { workspaceId: "ws-eng", conversationId: "moved" },
	});
	const client = new QueryClient();
	const host = document.body.appendChild(document.createElement("div"));
	const root = createRoot(host);
	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<WorkspaceMoveProposalCard
						workspaceId="ws-now"
						proposal={{
							requestId: "r1",
							conversationId: "this-chat",
							targetWorkspaceId: "ws-eng",
							reason: "You asked for it.",
							otherChat: {
								id: "other-chat",
								title: "Runner rollout",
								workspaceId: "ws-home",
							},
						}}
					/>
				</QueryClientProvider>,
			),
		);
		await vi.waitFor(() =>
			expect(host.textContent).toContain("Move “Runner rollout” to"),
		);
		expect(host.textContent).toContain(notice);
		expect(conversations.move).not.toHaveBeenCalled();
		await act(async () =>
			host
				.querySelector<HTMLButtonElement>(
					'[data-testid="workspace-chat-move-accept"]',
				)
				?.click(),
		);
		await vi.waitFor(() =>
			expect(host.textContent).toContain("Moved “Runner rollout” to"),
		);
		expect(conversations.move.mock.calls[0]?.[0]).toMatchObject({
			workspaceId: "ws-home",
			conversationId: "other-chat",
			confirmVisibility: true,
		});
		expect(navigate).not.toHaveBeenCalled();
	} finally {
		act(() => root.unmount());
		host.remove();
		client.clear();
	}
});
