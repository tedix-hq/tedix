import {
	onlineManager,
	QueryClient,
	QueryClientProvider,
} from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, onTestFinished, vi } from "vite-plus/test";
import { composerFormattingSetting } from "@/lib/browser-setting";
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
	workspacePreferencesQueryOptions,
} from "@/lib/query-options/workspaces";
import { conversationListQueryOptions } from "./chat-conversations";
import { ChatPage } from "./chat-page";
import { fakeWorkspaceChatClient } from "./workspace-chat-test-client";

// These drive the plain field; the formatted one has its own test.
beforeEach(() => composerFormattingSetting.set("off"));

const { createChatClient } = vi.hoisted(() => ({ createChatClient: vi.fn() }));
vi.mock("@/lib/workspace-chat-client", async (original) => ({
	...(await original<typeof import("@/lib/workspace-chat-client")>()),
	createWorkspaceChatClient: createChatClient,
}));

const ctoId = "085994c2-1a63-4b1f-b243-fc11c61c7870";

async function mountChat(queryClient: QueryClient, path: string) {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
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
			initialEntries: [path],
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
		const button = [
			...document.querySelectorAll<HTMLElement>('button, [role="menuitem"]'),
		].find(
			(candidate) =>
				candidate.textContent?.trim() === label ||
				candidate.getAttribute("aria-label") === label,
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
	return { host, router, click };
}

it("explains read-only access before a Viewer starts a private chat", async () => {
	onlineManager.setOnline(false);
	onTestFinished(() => onlineManager.setOnline(true));
	const cache = new QueryClient({
		defaultOptions: { queries: { staleTime: Infinity } },
	});
	cache.setQueryData<unknown>(operationalContextQueryOptions().queryKey, {
		authority: { permissions: ["os:read"] },
	});
	cache.setQueryData<unknown>(
		osQuery.osWorkspaces.workspaces.personal.queryKey({
			input: { create: false, defaultChats: true },
		}),
		{ workspace: null },
	);
	const { host } = await mountChat(cache, "/chat");
	expect(host.textContent).toContain("read-only access");
	expect(host.querySelector('[aria-label="New chat"]')).toBeNull();
	expect(cache.getMutationCache().getAll()).toHaveLength(0);
});

it("waits for the private chat list before declaring Recent chats empty", async () => {
	onlineManager.setOnline(false);
	onTestFinished(() => onlineManager.setOnline(true));
	const draft = fakeWorkspaceChatClient(null);
	createChatClient.mockReturnValue(draft.client);
	const cache = new QueryClient({
		defaultOptions: { queries: { staleTime: Infinity } },
	});
	cache.setQueryData(
		conversationListQueryOptions(undefined, false, undefined, true).queryKey,
		{ pages: [{ conversations: [] }], pageParams: [undefined] },
	);
	cache.setQueryData(
		osQuery.workspaceUnread.recentChats.queryKey({ input: {} }),
		{ chats: [] },
	);
	cache.setQueryData<unknown>(
		osQuery.osWorkspaces.workspaces.personal.queryKey({
			input: { create: false, defaultChats: true },
		}),
		{
			workspace: {
				id: "f39e23d8-52cc-46bd-8655-06beae1c7422",
				name: "Chats",
				ownerUserId: "person",
			},
		},
	);
	const { host } = await mountChat(cache, "/chat");
	expect(host.textContent).not.toContain("No chats yet");
	await act(async () =>
		draft.set({
			state: { ...draft.client.getSnapshot().state, conversationsLoaded: true },
		}),
	);
	expect(host.textContent).toContain("No chats yet");
});

const sendButton = (host: HTMLElement) =>
	host.querySelector<HTMLButtonElement>('[aria-label="Send"]')!;

const settingsButton = (host: HTMLElement) =>
	host.querySelector<HTMLButtonElement>(
		'button[aria-label$=" · Chat settings"]',
	)!;

async function fillDraft(host: HTMLElement, text = "Fresh question") {
	const input = host.querySelector("textarea")!;
	await act(async () => {
		Object.getOwnPropertyDescriptor(
			HTMLTextAreaElement.prototype,
			"value",
		)!.set!.call(input, text);
		input.dispatchEvent(new Event("input", { bubbles: true }));
	});
}

it.each([
	["active", "CTO", { tediId: ctoId }],
	["paused", "Workspace agent", { answerer: "agent" }],
] as const)(
	"starts a fresh chat from Brief with a %s source tedi and sends to %s",
	async (status, recipient, target) => {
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
						title: "Legacy chat",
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
						title: "Legacy chat",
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

		const { host, router, click } = await mountChat(
			queryClient,
			`/chat?conversation=${encodeURIComponent(tediChatConversationId(workspaceId, "source"))}`,
		);

		expect(host.querySelector('[aria-label="Send to CTO"]')).not.toBeNull();
		await click("Catch up");
		await click("Start a new chat");
		expect(router.state.location.search).toEqual({ workspace: workspaceId });
		expect(
			host.querySelector(`[aria-label="Send to ${recipient}"]`),
		).not.toBeNull();
		const fallbackNotice = () =>
			[...host.querySelectorAll('[role="status"]')].some((notice) =>
				notice.textContent?.includes("Workspace agent"),
			);
		expect(fallbackNotice()).toBe(status === "paused");

		await fillDraft(host);
		await act(async () => sendButton(host).click());
		expect(draft.calls).toContainEqual([
			"sendTurn",
			{ text: "Fresh question", ...target },
		]);

		await click("New");
		expect(
			host.querySelector('[aria-label="Send to Preferred tedi"]'),
		).toBeNull();
		await act(async () => settingsButton(host).click());
		expect(
			document.querySelector('[aria-label="Send to Preferred tedi"]'),
		).not.toBeNull();
		await act(async () => settingsButton(host).click());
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
		).toBeNull();
	},
);

const lead = {
	id: ctoId,
	name: "CTO",
	scope: "organization",
	status: "active",
	isolateAgentId: "cto-runtime",
};
const helper = {
	...lead,
	id: "3be7e920-f2a8-4975-8749-a13cb83cbcd8",
	name: "Support lead",
};
const desktop = {
	id: "9a56b18d-7158-47ae-a60d-20c89926e580",
	name: "Desktop & UX",
	visibility: "org",
	defaultTediId: lead.id,
};
const support = {
	...desktop,
	id: "f39e23d8-52cc-46bd-8655-06beae1c7422",
	name: "Support",
	defaultTediId: helper.id,
};

it("opens a blank profile chat for a member and blocks a tedi that becomes unavailable", async () => {
	onlineManager.setOnline(false);
	onTestFinished(() => onlineManager.setOnline(true));
	const draft = fakeWorkspaceChatClient(null);
	createChatClient.mockReturnValue(draft.client);
	const cache = new QueryClient({
		defaultOptions: { queries: { staleTime: Infinity } },
	});
	cache.setQueryData<unknown>(operationalContextQueryOptions().queryKey, {
		authority: { permissions: ["os:read", "os:author"] },
	});
	cache.setQueryData<unknown>(
		osQuery.osWorkspaces.workspaces.personal.queryKey({
			input: { create: false, defaultChats: true },
		}),
		{
			workspace: {
				...support,
				name: "Chats",
				visibility: "private",
				ownerUserId: "person",
			},
		},
	);
	cache.setQueryData<unknown>(userPreferencesQueryOptions().queryKey, {
		preferences: { conversationTediId: helper.id },
	});
	cache.setQueryData<unknown>(tediDetailQueryOptions(lead.id).queryKey, lead);
	const { host, router } = await mountChat(cache, `/chat?tedi=${lead.id}`);

	expect(router.state.location.search).toEqual({ tedi: lead.id });
	expect(host.querySelector('[aria-label="Send to CTO"]')).not.toBeNull();
	expect(host.querySelector('[aria-label="Workspace: Chats"]')).toBeNull();
	await act(async () => settingsButton(host).click());
	expect(
		document.querySelector('[aria-label="Workspace: Chats"]'),
	).not.toBeNull();
	await act(async () => settingsButton(host).click());
	expect(host.querySelector("textarea")?.value).toBe("");
	expect(sendButton(host).disabled).toBe(true);

	await act(async () => {
		cache.setQueryData<unknown>(tediDetailQueryOptions(lead.id).queryKey, {
			...lead,
			status: "paused",
		});
	});
	await vi.waitFor(() =>
		expect(host.textContent).toContain("This tedi is unavailable for chat."),
	);
	expect(host.querySelector("textarea")).toBeNull();
	expect(draft.calls.filter(([name]) => name === "sendTurn")).toEqual([]);
});

async function mountTopics(path: string, preference?: string | null) {
	// The test controls when the reads settle by setting their query data.
	onlineManager.setOnline(false);
	// Finish hooks run in reverse order. Unmount and clear paused queries
	// before going online, or they issue real requests during teardown.
	onTestFinished(() => onlineManager.setOnline(true));
	const desktopDraft = fakeWorkspaceChatClient(null);
	const supportDraft = fakeWorkspaceChatClient(null);
	createChatClient.mockImplementation(({ workspaceId }) =>
		workspaceId === desktop.id ? desktopDraft.client : supportDraft.client,
	);
	const cache = new QueryClient({
		defaultOptions: { queries: { staleTime: Infinity, retry: false } },
	});
	cache.setQueryData<unknown>(activeWorkspacesQueryOptions().queryKey, {
		items: [desktop, support],
	});
	cache.setQueryData<unknown>(workspacePreferencesQueryOptions().queryKey, {
		items: [desktop, support].map(({ id }) => ({
			workspaceId: id,
			favorite: true,
		})),
	});
	cache.setQueryData<unknown>(tediNamesQueryOptions().queryKey, {
		data: [lead, helper],
	});
	const setPreference = (tediId?: string | null) =>
		cache.setQueryData<unknown>(userPreferencesQueryOptions().queryKey, {
			preferences: { conversationTediId: tediId },
		});
	if (preference !== undefined) setPreference(preference);
	const { host, router } = await mountChat(cache, path);
	const recipient = (label: string) =>
		host.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`);
	const setWorkspace = (workspace: typeof desktop) =>
		cache.setQueryData<unknown>(
			workspaceDetailQueryOptions(workspace.id).queryKey,
			{ workspace },
		);
	const setTedi = (tedi: typeof lead) =>
		cache.setQueryData<unknown>(tediDetailQueryOptions(tedi.id).queryKey, tedi);
	return {
		host,
		router,
		recipient,
		setPreference,
		setWorkspace,
		setTedi,
		desktopDraft,
		supportDraft,
	};
}

it.each(["topic click", "direct reload"])(
	"uses the workspace default on first send after a %s",
	async (entry) => {
		const click = entry === "topic click";
		const chat = await mountTopics(
			`/chat?workspace=${click ? support.id : desktop.id}`,
		);
		const { host, desktopDraft, supportDraft, recipient } = chat;
		expect(recipient("Loading recipient…")).toBeNull();
		await act(async () => chat.setPreference());
		if (click) {
			const topic = [
				...host.querySelectorAll<HTMLButtonElement>("[data-chat-topic]"),
			].find((button) => button.textContent?.includes(desktop.name))!;
			await act(async () => topic.click());
			expect(chat.router.state.location.search).toEqual({
				workspace: desktop.id,
			});
			await act(async () => {
				chat.setWorkspace(support);
				chat.setTedi(helper);
			});
		}

		await fillDraft(host);
		// Sent early, the message is held until this workspace's default is known.
		await act(async () => sendButton(host).click());
		expect(desktopDraft.calls.filter(([name]) => name === "sendTurn")).toEqual(
			[],
		);

		await act(async () => chat.setWorkspace(desktop));
		await act(async () => chat.setTedi(lead));
		await vi.waitFor(async () => {
			await act(async () => {});
			expect(desktopDraft.calls.some(([name]) => name === "sendTurn")).toBe(
				true,
			);
		});
		expect(recipient("Send to CTO")).toBeNull();
		// With neither answerer field set, a first turn uses this workspace's default.
		expect(desktopDraft.calls.filter(([name]) => name === "sendTurn")).toEqual([
			["sendTurn", { text: "Fresh question" }],
		]);
		expect(supportDraft.calls.filter(([name]) => name === "sendTurn")).toEqual(
			[],
		);
	},
);

it.each([
	{
		mode: "picked tedi",
		preference: undefined,
		pick: helper.name,
		target: { tediId: helper.id },
	},
	{
		mode: "picked Workspace agent",
		preference: helper.id,
		pick: "Workspace agent",
		target: { answerer: "agent" },
	},
	{
		mode: "remembered tedi",
		preference: helper.id,
		target: { tediId: helper.id },
	},
	{
		mode: "remembered tedi matching the workspace default",
		preference: lead.id,
		target: { tediId: lead.id },
	},
	{
		mode: "remembered Workspace agent",
		preference: null,
		target: { answerer: "agent" },
	},
	{
		mode: "unavailable default",
		preference: undefined,
		target: { answerer: "agent" },
	},
])(
	"sends a fresh topic draft to the $mode recipient",
	async ({ mode, preference, pick, target }) => {
		const chat = await mountTopics(`/chat?workspace=${desktop.id}`, preference);
		const { host, recipient, desktopDraft } = chat;
		await act(async () => {
			chat.setWorkspace(desktop);
			if (preference === undefined) {
				chat.setPreference();
				chat.setTedi(
					mode === "unavailable default" ? { ...lead, status: "paused" } : lead,
				);
			}
		});
		if (pick) {
			if (preference === undefined)
				await act(async () => settingsButton(host).click());
			const trigger =
				preference === undefined
					? document.querySelector<HTMLButtonElement>(
							`[aria-label="Send to ${lead.name}"]`,
						)!
					: recipient(`Send to ${helper.name}`)!;
			await act(async () => trigger.click());
			const option = [
				...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
			].find((item) => item.textContent?.startsWith(pick))!;
			await act(async () => option.click());
		}
		await vi.waitFor(async () => {
			await act(async () => {});
			const label = `Send to ${target.tediId === lead.id ? lead.name : target.tediId ? helper.name : "Workspace agent"}`;
			if (mode === "unavailable default" || target.tediId === lead.id)
				expect(recipient(label)).toBeNull();
			else expect(recipient(label)).not.toBeNull();
		});
		await fillDraft(host);
		await act(async () => sendButton(host).click());
		expect(desktopDraft.calls.filter(([name]) => name === "sendTurn")).toEqual([
			["sendTurn", { text: "Fresh question", ...target }],
		]);
	},
);

it("keeps budget edits until Send and sends them to the selected tedi", async () => {
	const { host, desktopDraft } = await mountTopics(
		`/chat?workspace=${desktop.id}`,
		helper.id,
	);
	const starter = [...host.querySelectorAll("button")].find(
		(button) => button.textContent?.trim() === "Try a sample budget",
	)!;
	await act(async () => starter.click());
	const input = host.querySelector("textarea")!;
	expect(input.value).toContain("SUM");
	const text = input.value.replace("$30", "$40");
	expect(text).not.toBe(input.value);
	await fillDraft(host, text);
	await act(async () => starter.click());
	expect(input.value).toBe(text);
	const sends = () =>
		desktopDraft.calls.filter(([name]) => name === "sendTurn");
	expect(sends()).toEqual([]);
	await act(async () => sendButton(host).click());
	expect(sends()).toEqual([["sendTurn", { text, tediId: helper.id }]]);
});

it("starts a skill request in chat and sends it only when the person chooses to", async () => {
	const { host, router, desktopDraft } = await mountTopics(
		`/chat?workspace=${desktop.id}`,
		null,
	);
	await fillDraft(host, "Unrelated unsent chat");
	await act(async () => {
		await router.navigate({
			to: "/chat",
			search: { workspace: desktop.id, draftSkill: true },
		});
	});
	expect(host.textContent).toContain("Pick a tedi and describe the task");
	const prompt = host.querySelector("textarea")!.value;
	expect(prompt).toContain("Save a draft skill with a script");
	const sends = () =>
		desktopDraft.calls.filter(([name]) => name === "sendTurn");
	expect(sends()).toEqual([]);

	await act(async () => settingsButton(host).click());
	await act(async () =>
		document
			.querySelector<HTMLButtonElement>(
				'[aria-label="Send to Workspace agent"]',
			)!
			.click(),
	);
	const option = [
		...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
	].find((item) => item.textContent?.trim() === helper.name)!;
	await act(async () => option.click());
	const text = prompt + "Summarize open requests every Monday when I ask.";
	await fillDraft(host, text);
	await act(async () => sendButton(host).click());
	expect(sends()).toEqual([["sendTurn", { text, tediId: helper.id }]]);

	await act(async () => {
		await router.navigate({ to: "/chat", search: { workspace: desktop.id } });
	});
	expect(host.querySelector("textarea")!.value).toBe("Unrelated unsent chat");
});

it("quotes an answer in a new private chat and keeps every draft when the person goes back", async () => {
	const at = "2026-12-18T12:00:00Z";
	const chats = { ...support, name: "Chats", visibility: "private" };
	const sourceId = tediChatConversationId(desktop.id, "source");
	const source = fakeWorkspaceChatClient("source");
	source.feed([
		{
			seq: 1,
			at,
			conversationId: "source",
			type: "turn.started",
			turnId: "t1",
			text: "Which plan?",
			authorId: "person",
			authorKind: "person",
			respondingTediId: lead.id,
		},
		{
			seq: 2,
			at,
			conversationId: "source",
			type: "assistant.done",
			turnId: "t1",
			messageId: "m1",
			text: "Decision: ship plan B.\n\nIt costs less.",
		},
		{
			seq: 3,
			at,
			conversationId: "source",
			type: "turn.finished",
			turnId: "t1",
			status: "done",
			durationMs: 1000,
		},
	]);
	const shared = fakeWorkspaceChatClient(null);
	const personal = fakeWorkspaceChatClient(null);
	createChatClient.mockImplementation(({ workspaceId, conversationId }) =>
		workspaceId === chats.id
			? personal.client
			: conversationId
				? source.client
				: shared.client,
	);
	const cache = new QueryClient({
		defaultOptions: { queries: { staleTime: Infinity, retry: false } },
	});
	cache.setQueryData<unknown>(
		osQuery.osWorkspaces.workspaces.personal.queryKey({
			input: { create: false, defaultChats: true },
		}),
		{ workspace: { ...chats, ownerUserId: "person" } },
	);
	cache.setQueryData<unknown>(activeWorkspacesQueryOptions().queryKey, {
		items: [desktop],
	});
	cache.setQueryData<unknown>(tediNamesQueryOptions().queryKey, {
		data: [lead, helper],
	});
	cache.setQueryData<unknown>(tediDetailQueryOptions(lead.id).queryKey, lead);
	cache.setQueryData<unknown>(
		tediDetailQueryOptions(helper.id).queryKey,
		helper,
	);
	cache.setQueryData<unknown>(userPreferencesQueryOptions().queryKey, {
		preferences: { conversationTediId: helper.id },
	});
	cache.setQueryData<unknown>(operationalContextQueryOptions().queryKey, {
		authority: { permissions: [] },
	});
	cache.setQueryData<unknown>(modelCatalogQueryOptions().queryKey, {});
	const { host, router, click } = await mountChat(
		cache,
		`/chat?workspace=${chats.id}`,
	);
	const text = () => host.querySelector("textarea")!.value;
	const open = (search: Record<string, string>) =>
		act(async () => {
			await router.navigate({ to: "/chat", search });
		});
	const sends = (chat: typeof personal) =>
		chat.calls.filter(([name]) => name === "sendTurn");

	// Unsent text in the ordinary new chat and in the source chat.
	await fillDraft(host, "Unrelated new chat");
	await open({ conversation: sourceId });
	await fillDraft(host, "Unsent reply to the source");

	await click("More reply actions");
	await click("Continue in new chat");
	const quoted = `From [an earlier chat](/chat?conversation=${encodeURIComponent(sourceId)}):\n\n> Decision: ship plan B.\n>\n> It costs less.\n\n`;
	expect(text()).toBe(quoted);
	expect(router.state.location.search).toMatchObject({
		workspace: chats.id,
		from: sourceId,
	});
	// The tedi that gave the answer replies, not the person's usual one.
	expect(host.querySelector('[aria-label="Send to CTO"]')).not.toBeNull();

	const edited = `${quoted}Plan the rollout.`;
	await fillDraft(host, edited);
	await click("Back to source chat");
	expect(router.state.location.search.conversation).toBe(sourceId);
	expect(host.textContent).toContain("Decision: ship plan B.");
	expect(text()).toBe("Unsent reply to the source");
	await open({ workspace: chats.id });
	expect(text()).toBe("Unrelated new chat");

	await open({ conversation: sourceId });
	await click("More reply actions");
	await click("Continue in new chat");
	expect(text()).toBe(edited);
	expect([source, shared, personal].flatMap(sends)).toEqual([]);

	await act(async () => sendButton(host).click());
	expect(sends(personal)).toEqual([
		["sendTurn", { text: edited, tediId: lead.id }],
	]);
	expect([source, shared].flatMap(sends)).toEqual([]);
});
