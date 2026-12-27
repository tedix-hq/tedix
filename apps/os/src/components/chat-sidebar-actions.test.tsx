import { tediChatConversationId } from "@/lib/chat-tedi-conversations";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { useConversationActions } from "./chat-sidebar-actions";

vi.mock("@/lib/api", () => ({
	osApi: {
		kernelRuntime: { listConversations: vi.fn() },
		workspaceUnread: { recentChats: vi.fn() },
		osWorkspaces: { workspaces: { personal: vi.fn() } },
	},
}));

const conversationId = tediChatConversationId(
	"11111111-1111-4111-8111-111111111111",
	"chat-id",
);
const fallback = "This conversation changed or is busy. Try again.";

function RenameAction() {
	const { rename, footer } = useConversationActions({
		activeConversationId: conversationId,
		onSelect: () => {},
		showArchived: false,
		showAutomated: false,
		normalizedSearch: undefined,
		activeAutomatedId: undefined,
		extras: new Map(),
	});
	return (
		<>
			<button
				type="button"
				onClick={() => rename.mutate({ conversationId, title: "New title" })}
			>
				Rename
			</button>
			{footer}
		</>
	);
}

it.each([
	["empty conflict", new Response(null, { status: 409 }), fallback],
	["blank conflict", new Response(" \n ", { status: 409 }), fallback],
	[
		"JSON conflict",
		Response.json({ error: "busy" }, { status: 409 }),
		fallback,
	],
	[
		"JSON sent as text",
		new Response('{"error":"busy"}', { status: 409 }),
		fallback,
	],
	[
		"plain-text conflict",
		new Response(" This conversation is being moved ", { status: 409 }),
		"This conversation is being moved",
	],
	["fetch failure", new TypeError("Failed to fetch"), fallback],
] as const)(
	"shows a readable message for a workspace chat %s",
	async (_, result, message) => {
		const request = vi.fn<typeof fetch>();
		if (result instanceof Error) request.mockRejectedValueOnce(result);
		else request.mockResolvedValueOnce(result);
		vi.stubGlobal("fetch", request);
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		vi.useFakeTimers();
		const client = new QueryClient();
		const host = document.body.appendChild(document.createElement("div"));
		const root = createRoot(host);
		try {
			await act(async () => {
				root.render(
					<QueryClientProvider client={client}>
						<RenameAction />
					</QueryClientProvider>,
				);
			});
			await act(async () => {
				host.querySelector("button")?.click();
			});
			await act(async () => {
				await vi.advanceTimersByTimeAsync(0);
			});
			expect(host.querySelector('[role="alert"]')?.textContent).toBe(message);
		} finally {
			act(() => root.unmount());
			host.remove();
			client.clear();
			vi.useRealTimers();
			vi.unstubAllGlobals();
		}
	},
);
