// @vitest-environment happy-dom

import type { HomeConversation } from "@tedix/api-contract/schemas/kernel-runtime";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { tediChatConversationId } from "@/lib/chat-tedi-conversations";

const listConversations = vi.hoisted(() => vi.fn());
const listWorkspaces = vi.hoisted(() => vi.fn());
const moveTargets = vi.hoisted(() => vi.fn());
const move = vi.hoisted(() => vi.fn());
const navigate = vi.hoisted(() => vi.fn());
const toastMessage = vi.hoisted(() => vi.fn());

vi.mock("@/components/kumo/toast", () => ({
	toast: { message: toastMessage, error: vi.fn() },
}));

vi.mock("@tanstack/react-router", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tanstack/react-router")>()),
	useNavigate: () => navigate,
}));

vi.mock("@/lib/api", () => ({
	osApi: {
		kernelRuntime: { listConversations },
		workspaceUnread: { recentChats: vi.fn() },
		osWorkspaces: {
			outputs: {},
			workspaces: { list: listWorkspaces },
			conversations: { moveTargets, move },
		},
	},
}));

import {
	ChatConversationHeader,
	ChatSidebar,
	conversationListQueryOptions,
} from "./chat-sidebar";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const WORKSPACE_ID = "11111111-1111-4111-8111-111111111111";
const CONVERSATION_ID = "home:os:cache-safe";
const CONVERSATION: HomeConversation = {
	id: CONVERSATION_ID,
	organizationId: "33333333-3333-4333-8333-333333333333",
	title: "Cache-safe navigation",
	status: "active",
	channel: "home",
	lastMessageAt: "2026-08-30T20:00:00.000Z",
	messageCount: 2,
	createdAt: "2026-08-30T19:00:00.000Z",
	updatedAt: "2026-08-30T20:00:00.000Z",
	pinnedAt: null,
	origin: "human",
};

let cleanup: (() => Promise<void>) | undefined;

afterEach(async () => {
	await cleanup?.();
	cleanup = undefined;
	vi.resetAllMocks();
});

function mount(ui: React.ReactNode) {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	cleanup = async () => {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
	};
	act(() =>
		root.render(
			<QueryClientProvider client={client}>{ui}</QueryClientProvider>,
		),
	);
	return { client, host };
}

function BackNavigationHarness() {
	const [showList, setShowList] = useState(false);
	return showList ? (
		<ChatSidebar
			activeConversationId={CONVERSATION_ID}
			workspaceId={WORKSPACE_ID}
			onSelect={() => {}}
		/>
	) : (
		<ChatConversationHeader
			conversationId={CONVERSATION_ID}
			workspaceId={WORKSPACE_ID}
			onBack={() => setShowList(true)}
			onDeleted={() => {}}
		/>
	);
}

describe("workspace conversation back-navigation", () => {
	it("loads the personal page after an automated page was cached by the header", async () => {
		const openAutomated = {
			...CONVERSATION,
			title: "Open automated chat",
			origin: "agent" as const,
		};
		const otherAutomated = {
			...openAutomated,
			id: "home:os:other-automation",
			title: "Other automated chat",
		};
		const personal = { ...CONVERSATION, id: "home:os:personal" };
		listConversations.mockImplementation(async ({ excludeAutomated }) =>
			excludeAutomated
				? { conversations: [personal], nextCursor: null }
				: {
						conversations: [openAutomated, otherAutomated],
						nextCursor: "older-page",
					},
		);
		const { client, host } = mount(<BackNavigationHarness />);
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 20));
		});
		expect(listConversations).toHaveBeenCalledTimes(1);
		await act(async () => {
			await vi.waitFor(() => {
				expect(host.textContent).toContain("Open automated chat");
			});
		});
		expect(
			client.getQueryData(conversationListQueryOptions(WORKSPACE_ID).queryKey),
		).toMatchObject({
			pages: [{ conversations: [openAutomated, otherAutomated] }],
		});

		await act(async () => {
			(
				host.querySelector(
					'[aria-label="Back to conversations"]',
				) as HTMLButtonElement
			).click();
		});

		expect(host.textContent).toContain("Conversations");
		expect(listWorkspaces).not.toHaveBeenCalled();
		await act(async () => {
			await vi.waitFor(() => {
				expect(host.textContent).toContain(personal.title);
				expect(host.textContent).toContain("Open automated chat");
				expect(
					host.querySelector('[aria-label="Search conversations"]'),
				).not.toBeNull();
			});
		});
		expect(host.textContent).not.toContain("Other automated chat");
		expect(
			client.getQueryData(
				conversationListQueryOptions(WORKSPACE_ID, false, undefined, true)
					.queryKey,
			),
		).toMatchObject({ pages: [{ conversations: [personal] }] });
		expect(listConversations).toHaveBeenCalledWith({
			limit: 50,
			workspaceId: WORKSPACE_ID,
			includeArchived: false,
			excludeAutomated: true,
		});
	});

	it("moves the chat named by its row action to a shared workspace", async () => {
		const destination = {
			workspaceId: "22222222-2222-4222-8222-222222222222",
			conversationId: "moved-chat",
		};
		const selected = vi.fn();
		const chat = {
			...CONVERSATION,
			id: tediChatConversationId(WORKSPACE_ID, "source-chat"),
			title: "Runner rollout",
			tedi: { id: null, name: "Workspace agent", avatar: null },
		};
		listConversations.mockResolvedValue({ conversations: [] });
		moveTargets.mockResolvedValue({
			items: [
				{
					id: destination.workspaceId,
					name: "Engineering",
					visibilityNotice:
						"Engineering members will be able to see this chat.",
				},
			],
		});
		move.mockResolvedValue({ destination });
		const { host } = mount(
			<ChatSidebar
				activeConversationId={null}
				onSelect={selected}
				extraConversations={[chat]}
			/>,
		);
		act(() =>
			host
				.querySelector<HTMLButtonElement>(
					'[aria-label="Actions for Runner rollout"]',
				)!
				.click(),
		);
		const action = [
			...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
		].find((item) => item.textContent === "Move to…");
		expect(action).toBeDefined();
		act(() => action!.click());
		await act(async () => {
			await vi.waitFor(() =>
				expect(document.querySelector('[role="radio"]')).not.toBeNull(),
			);
		});
		expect(moveTargets).toHaveBeenCalledWith(
			{ workspaceId: WORKSPACE_ID },
			expect.anything(),
		);
		act(() => document.querySelector<HTMLElement>('[role="radio"]')!.click());
		expect(document.body.textContent).toContain(
			"Engineering members will be able to see this chat.",
		);
		const button = [...document.querySelectorAll("button")].find(
			(candidate) => candidate.textContent === "Move to Engineering",
		);
		await act(async () => button!.click());
		expect(move).toHaveBeenCalledWith({
			workspaceId: WORKSPACE_ID,
			conversationId: "source-chat",
			targetWorkspaceId: destination.workspaceId,
			confirmVisibility: true,
		});
		expect(navigate).toHaveBeenCalledWith({
			to: "/chat",
			search: {
				conversation: tediChatConversationId(
					destination.workspaceId,
					destination.conversationId,
				),
			},
			replace: true,
		});
		expect(selected).not.toHaveBeenCalled();
	});

	it("copies an absolute /chat link for the chat named by its row action", async () => {
		const writeText = vi.fn().mockResolvedValue(undefined);
		Object.defineProperty(navigator, "clipboard", {
			value: { writeText },
			configurable: true,
		});
		const id = tediChatConversationId(WORKSPACE_ID, "source-chat");
		listConversations.mockResolvedValue({ conversations: [] });
		const { host } = mount(
			<ChatSidebar
				activeConversationId={null}
				onSelect={vi.fn()}
				extraConversations={[
					{
						...CONVERSATION,
						id,
						title: "Runner rollout",
						tedi: { id: null, name: "Workspace agent", avatar: null },
					},
				]}
			/>,
		);
		act(() =>
			host
				.querySelector<HTMLButtonElement>(
					'[aria-label="Actions for Runner rollout"]',
				)!
				.click(),
		);
		const item = [
			...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
		].find((candidate) => candidate.textContent === "Copy link");
		await act(async () => item!.click());
		expect(writeText).toHaveBeenCalledWith(
			`${window.location.origin}/chat?conversation=${encodeURIComponent(id)}`,
		);
		expect(toastMessage).toHaveBeenCalledWith("Link copied");
	});
});
