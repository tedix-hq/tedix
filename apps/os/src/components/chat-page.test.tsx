import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, vi } from "vite-plus/test";
import { validateChatSearch } from "@/lib/canvas-search";
import { tediChatConversationId } from "@/lib/chat-tedi-conversations";
import { osQuery } from "@/lib/os-query-options";
import {
	operationalContextQueryOptions,
	userPreferencesQueryOptions,
} from "@/lib/query-options/admin";
import {
	modelCatalogQueryOptions,
	tediDetailQueryOptions,
	tediNamesQueryOptions,
} from "@/lib/query-options/tedis";
import {
	activeWorkspacesQueryOptions,
	workspaceDetailQueryOptions,
} from "@/lib/query-options/workspaces";
import { conversationListQueryOptions } from "./chat-conversations";
import { ChatPage } from "./chat-page";
import { fakeWorkspaceChatClient } from "./workspace-chat-test-client";

const { createChatClient } = vi.hoisted(() => ({ createChatClient: vi.fn() }));
vi.mock("@/lib/workspace-chat-client", async (original) => ({
	...(await original<typeof import("@/lib/workspace-chat-client")>()),
	createWorkspaceChatClient: createChatClient,
}));

const ctoId = "085994c2-1a63-4b1f-b243-fc11c61c7870";

it.each([
	["active", "CTO", { tediId: ctoId }],
	["paused", "Workspace agent", { answerer: "agent" }],
] as const)(
	"starts a fresh chat from Brief with a %s source tedi and sends to %s",
	async (status, recipient, target) => {
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		const workspaceId = "9a56b18d-7158-47ae-a60d-20c89926e580";
		const personalId = "f39e23d8-52cc-46bd-8655-06beae1c7422";
		const cto = {
			id: ctoId,
			name: "CTO",
			scope: "organization",
			status,
		};
		const preferred = {
			id: "3be7e920-f2a8-4975-8749-a13cb83cbcd8",
			name: "Preferred tedi",
			scope: "organization",
			status: "active",
		};
		const workspace = {
			id: workspaceId,
			name: "Desktop & UX",
			visibility: "org",
			defaultTediId: preferred.id,
		};
		const lastMessageAt = "2026-12-18T12:00:00Z";
		const source = fakeWorkspaceChatClient("source");
		source.set({
			state: {
				...source.client.getSnapshot().state,
				conversationsLoaded: true,
				conversations: [
					{
						id: "source",
						title: "Engineering",
						tediId: cto.id,
						updatedAt: lastMessageAt,
						lastTurnAt: null,
					},
					{
						id: "legacy",
						title: "Legacy conversation",
						tediId: null,
						updatedAt: lastMessageAt,
						lastTurnAt: lastMessageAt,
					},
				],
			},
		});
		const draft = fakeWorkspaceChatClient(null);
		createChatClient.mockImplementation((options) =>
			options.workspaceId === workspaceId && options.conversationId === null
				? draft.client
				: source.client,
		);
		const queryClient = new QueryClient({
			defaultOptions: { queries: { staleTime: Infinity, retry: false } },
		});
		queryClient.setQueryData<unknown>(activeWorkspacesQueryOptions().queryKey, {
			items: [workspace],
		});
		queryClient.setQueryData<unknown>(
			workspaceDetailQueryOptions(workspaceId).queryKey,
			{ workspace },
		);
		queryClient.setQueryData(
			conversationListQueryOptions(undefined, false, undefined, true).queryKey,
			{ pages: [{ conversations: [] }], pageParams: [undefined] },
		);
		queryClient.setQueryData(
			osQuery.workspaceUnread.recentChats.queryKey({ input: {} }),
			{
				chats: [
					{
						workspaceId,
						workspaceName: workspace.name,
						conversationId: "legacy",
						title: "Legacy conversation",
						lastMessageAt,
					},
				],
			},
		);
		queryClient.setQueryData<unknown>(
			osQuery.osWorkspaces.workspaces.personal.queryKey({
				input: { create: false, defaultChats: true },
			}),
			{ workspace: { id: personalId, ownerUserId: "person", name: "Chats" } },
		);
		queryClient.setQueryData<unknown>(userPreferencesQueryOptions().queryKey, {
			preferences: { conversationTediId: preferred.id },
		});
		queryClient.setQueryData<unknown>(tediNamesQueryOptions().queryKey, {
			data: [cto],
		});
		queryClient.setQueryData<unknown>(
			tediDetailQueryOptions(cto.id).queryKey,
			cto,
		);
		queryClient.setQueryData<unknown>(
			tediDetailQueryOptions(preferred.id).queryKey,
			preferred,
		);
		queryClient.setQueryData(
			osQuery.osWorkspaces.workspaces.readBrief.queryKey({
				input: { workspaceId },
			}),
			{
				memoryMode: "manual",
				canManageMemory: false,
				memoryDigest: [],
				memoryLessons: [],
				memoryPolicy: null,
				activeLessonCount: 0,
				approvedBrief: null,
				approvedKeys: 0,
				pendingCount: 0,
				pending: [],
			},
		);
		queryClient.setQueryData<unknown>(
			operationalContextQueryOptions().queryKey,
			{
				authority: { permissions: [] },
			},
		);
		queryClient.setQueryData<unknown>(modelCatalogQueryOptions().queryKey, {});

		const rootRoute = createRootRoute();
		const sessionRoute = createRoute({
			getParentRoute: () => rootRoute,
			id: "_session",
		});
		const tenantRoute = createRoute({
			getParentRoute: () => sessionRoute,
			id: "_tenant",
		});
		const chatRoute = createRoute({
			getParentRoute: () => tenantRoute,
			path: "/chat",
			validateSearch: validateChatSearch,
			component: ChatPage,
		});
		const router = createRouter({
			routeTree: rootRoute.addChildren([
				sessionRoute.addChildren([tenantRoute.addChildren([chatRoute])]),
			]),
			history: createMemoryHistory({
				initialEntries: [
					`/chat?conversation=${encodeURIComponent(tediChatConversationId(workspaceId, "source"))}`,
				],
			}),
		});
		const host = document.body.appendChild(document.createElement("div"));
		const root = createRoot(host);
		onTestFinished(() => {
			act(() => root.unmount());
			host.remove();
			queryClient.clear();
			createChatClient.mockReset();
			sessionStorage.clear();
			vi.unstubAllGlobals();
		});
		const click = async (label: string) => {
			const button = [...document.querySelectorAll("button")].find(
				(candidate) => candidate.textContent?.trim() === label,
			);
			if (!button) throw new Error(`Missing button: ${label}`);
			await act(async () => button.click());
		};
		await act(async () => {
			await router.load();
			root.render(
				<QueryClientProvider client={queryClient}>
					<RouterProvider router={router} />
				</QueryClientProvider>,
			);
		});

		expect(host.querySelector('[aria-label="Send to CTO"]')).not.toBeNull();
		await click("Brief");
		await click("Fresh chat");
		expect(router.state.location.search).toEqual({ workspace: workspaceId });
		expect(
			host.querySelector(`[aria-label="Send to ${recipient}"]`),
		).not.toBeNull();
		const fallbackNotice = () =>
			[...host.querySelectorAll('[role="status"]')].some((notice) =>
				notice.textContent?.includes("Workspace agent"),
			);
		expect(fallbackNotice()).toBe(status === "paused");

		const input = host.querySelector("textarea")!;
		const send = host.querySelector<HTMLButtonElement>('[aria-label="Send"]')!;
		await act(async () => {
			Object.getOwnPropertyDescriptor(
				HTMLTextAreaElement.prototype,
				"value",
			)!.set!.call(input, "Fresh question");
			input.dispatchEvent(new Event("input", { bubbles: true }));
		});
		await act(async () => send.click());
		expect(draft.calls).toContainEqual([
			"sendTurn",
			{ text: "Fresh question", ...target },
		]);

		await click("New");
		expect(
			host.querySelector('[aria-label="Send to Preferred tedi"]'),
		).not.toBeNull();
		if (status === "paused") expect(fallbackNotice()).toBe(false);

		const legacyId = tediChatConversationId(workspaceId, "legacy");
		const legacyRow = host.querySelector(
			`[data-conversation-id="${legacyId}"]`,
		);
		expect(legacyRow?.textContent).toContain(preferred.name);
		await act(async () => legacyRow?.querySelector("button")?.click());
		expect(router.state.location.search.conversation).toBe(legacyId);
		expect(
			host.querySelector('[aria-label="Send to Preferred tedi"]'),
		).not.toBeNull();
	},
);
