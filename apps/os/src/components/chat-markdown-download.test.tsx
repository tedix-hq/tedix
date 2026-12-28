import { Toaster, toast } from "@/components/kumo/toast";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { HomeConversation } from "@tedix/api-contract/schemas/kernel-conversations";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { ChatConversationHeader } from "./chat-conversation-header";
import { useConversationActions } from "./chat-sidebar-actions";

const kernelRuntime = vi.hoisted(() => ({
	listConversations: vi.fn(),
	readMessages: vi.fn(),
}));
vi.mock("@/lib/api", () => ({
	osApi: {
		kernelRuntime,
		osWorkspaces: { workspaces: { personal: vi.fn() } },
		workspaceUnread: { chatGroups: vi.fn() },
	},
}));

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const conversation: HomeConversation = {
	id: "home:main",
	organizationId: "org-example",
	title: "Example chat",
	status: "active",
	createdAt: "2026-12-01T09:00:00Z",
};

function SidebarDownloadAction() {
	const { menuActions } = useConversationActions({
		activeConversationId: conversation.id,
		onSelect: () => {},
		showArchived: false,
		showAutomated: false,
		normalizedSearch: undefined,
		activeAutomatedId: undefined,
		extras: new Map(),
	});
	const download = menuActions(conversation).find(
		(action) => action.label === "Download as Markdown",
	);
	return (
		<button aria-label="Download as Markdown" onClick={download?.onSelect} />
	);
}

it.each(["header", "sidebar"] as const)(
	"shows an error toast when a Markdown download from the %s cannot read all messages",
	async (surface) => {
		kernelRuntime.listConversations.mockResolvedValue({
			conversations: [conversation],
		});
		kernelRuntime.readMessages
			.mockReset()
			.mockResolvedValueOnce({ messages: [], nextCursor: "next-page" })
			.mockRejectedValueOnce(new Error("Could not read messages"));

		const client = new QueryClient();
		const host = document.body.appendChild(document.createElement("div"));
		const root = createRoot(host);
		try {
			await act(async () => {
				root.render(
					<QueryClientProvider client={client}>
						{surface === "header" ? (
							<ChatConversationHeader
								conversationId={conversation.id}
								onBack={() => {}}
								onDeleted={() => {}}
							/>
						) : (
							<SidebarDownloadAction />
						)}
						<Toaster />
					</QueryClientProvider>,
				);
			});
			if (surface === "header") {
				await act(async () => {
					host
						.querySelector<HTMLButtonElement>('[aria-label="Chat actions"]')
						?.click();
				});
			}
			await act(async () => {
				const action =
					surface === "header"
						? Array.from(
								document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
							).find(
								(item) => item.textContent?.trim() === "Download as Markdown",
							)
						: host.querySelector<HTMLElement>(
								'[aria-label="Download as Markdown"]',
							);
				expect(action).toBeDefined();
				action?.click();
			});

			expect(kernelRuntime.readMessages).toHaveBeenLastCalledWith({
				conversationId: conversation.id,
				limit: 500,
				cursor: "next-page",
			});
			expect(
				document.querySelector("[data-os-toast-outlet] [data-toast-title]")
					?.textContent,
			).toBe("Could not download the chat. Try again.");
		} finally {
			act(() => {
				toast.dismiss();
				root.unmount();
			});
			host.remove();
			client.clear();
		}
	},
);
