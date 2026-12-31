import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { toast, Toaster } from "@/components/kumo/toast";
import { WorkspaceMoveProposalCard } from "./workspace-chat-move-card";

const conversations = vi.hoisted(() => ({
	moveTargets: vi.fn(),
	redirect: vi.fn(),
	move: vi.fn(),
	declineMove: vi.fn(),
}));
const navigate = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api", () => ({
	osApi: {
		workspaceUnread: { recentChats: vi.fn() },
		osWorkspaces: {
			conversations,
			outputs: {},
			workspaces: {
				get: async ({ workspaceId }: { workspaceId: string }) => ({
					workspace: {
						name: workspaceId === "ws-home" ? "Home" : "Engineering",
					},
				}),
			},
		},
	},
}));
vi.mock("@tanstack/react-router", async (original) => ({
	...(await original<typeof import("@tanstack/react-router")>()),
	useNavigate: () => navigate,
}));

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

// Moving the chat that shows the card instead would expose the wrong chat.
it("moves the named chat and requires current access before moving it back", async () => {
	const notice = "Members of the destination workspace will see this chat.";
	let canReturn = false;
	conversations.moveTargets.mockImplementation(async ({ workspaceId }) => ({
		items:
			workspaceId === "ws-home"
				? [{ id: "ws-eng", name: "Engineering", visibilityNotice: notice }]
				: canReturn
					? [{ id: "ws-home", name: "Home", visibilityNotice: notice }]
					: [],
	}));
	const moved = { workspaceId: "ws-eng", conversationId: "moved" };
	const returned = { workspaceId: "ws-home", conversationId: "returned" };
	let destination: typeof moved | null = null;
	conversations.redirect.mockImplementation(async () => ({ destination }));
	conversations.move.mockImplementation(async ({ workspaceId }) => {
		destination = workspaceId === "ws-home" ? moved : returned;
		return { destination };
	});
	const client = new QueryClient();
	const host = document.body.appendChild(document.createElement("div"));
	const root = createRoot(host);
	const button = (label: string, root: ParentNode = document) =>
		[...root.querySelectorAll("button")].find(
			(button) => button.textContent?.trim() === label,
		);
	const dialog = () =>
		document.querySelector<HTMLElement>('[data-slot="dialog-popup"]')!;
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
					<Toaster />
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
		await vi.waitFor(() =>
			expect(document.body.textContent).toContain(
				"Chat moved from Home to Engineering",
			),
		);
		await act(async () => button("Move back")?.click());
		await vi.waitFor(() => {
			expect(dialog()?.textContent).toContain(
				"You can no longer move this chat",
			);
			expect(button("Move back", dialog())?.disabled).toBe(true);
		});
		expect(conversations.move).toHaveBeenCalledTimes(1);

		await act(async () => button("Cancel", dialog())?.click());
		await vi.waitFor(() => expect(dialog()).toBeNull());
		canReturn = true;
		await act(async () => button("Move back")?.click());
		await vi.waitFor(() => {
			expect(dialog()?.textContent).toContain(notice);
			expect(button("Move back", dialog())?.disabled).toBe(false);
		});
		expect(conversations.move).toHaveBeenCalledTimes(1);
		await act(async () => button("Move back", dialog())?.click());
		await vi.waitFor(() =>
			expect(conversations.move).toHaveBeenLastCalledWith({
				workspaceId: "ws-eng",
				conversationId: "moved",
				targetWorkspaceId: "ws-home",
				confirmVisibility: true,
			}),
		);
		expect(navigate).not.toHaveBeenCalled();
	} finally {
		act(() => {
			toast.dismiss();
			root.unmount();
		});
		host.remove();
		client.clear();
	}
});
