import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { userProfileQueryOptions } from "@/lib/query-options/admin";
import { initialWorkspaceChatState } from "@/lib/workspace-chat-state";
import { applyWorkspaceChatEvents } from "@/lib/workspace-chat-turn-events";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { WorkspaceChatBrief } from "./workspace-chat-brief";
import { useRememberSeenReplies } from "./workspace-chat-return";

const api = vi.hoisted(() => ({
	readBrief: async () => new Promise<never>(() => {}),
	activity: vi.fn(),
	listReadinessProjection: vi.fn(),
	listAttemptCliProjection: vi.fn(),
	listActivity: vi.fn(),
}));
vi.mock("@/lib/api", () => ({
	osApi: {
		osWorkspaces: { workspaces: api },
		workItems: api,
		userProfile: { getMine: vi.fn() },
	},
}));

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
const host = document.createElement("div");
const select = vi.fn();
const at = "2026-12-20T12:00:00.000Z";
const initial = initialWorkspaceChatState("chat");
const client = new QueryClient({
	defaultOptions: { queries: { retry: false } },
});
function Brief({
	workspaceId,
	viewerId,
	state,
}: {
	workspaceId: string;
	viewerId: string;
	state: typeof initial;
}) {
	// The chat owns this and renders the Brief, as here.
	useRememberSeenReplies(
		workspaceId,
		{ ...state, viewerId, conversationsLoaded: true },
		true,
	);
	return (
		<QueryClientProvider client={client}>
			<WorkspaceChatBrief
				connected
				workspaceId={workspaceId}
				state={{ ...state, viewerId, conversationsLoaded: true }}
				conversationId="chat"
				select={select}
				onFreshChat={vi.fn()}
				freshChatDisabled={false}
				catchingUp={false}
				canWrite={false}
			/>
		</QueryClientProvider>
	);
}
async function openChanges() {
	await act(async () => host.querySelector("button")!.click());
	return document.querySelector<HTMLElement>(
		'[role="dialog"] [aria-label="Since your last visit"]',
	)!;
}
let root = createRoot(host);
let visitNumber = 0;
async function visit(viewerId = "alex", workspaceId = "team", state = initial) {
	client.setQueryData(userProfileQueryOptions().queryKey, {
		id: `member-${viewerId}`,
		email: `${viewerId}@example.test`,
		name: viewerId,
		avatarUrl: null,
		welcomeCompleted: true,
		revision: 1,
		updatedAt: at,
	});
	await act(async () =>
		root.render(
			<Brief
				key={++visitNumber}
				workspaceId={workspaceId}
				viewerId={viewerId}
				state={state}
			/>,
		),
	);
}
afterEach(() => {
	act(() => root.unmount());
	root = createRoot(host);
	localStorage.clear();
	client.clear();
	vi.resetAllMocks();
});

it("keeps each person's workspace position through failed loads and reloads", async () => {
	api.activity.mockResolvedValue({ items: [], next: null });
	await visit();
	api.activity.mockRejectedValueOnce(new Error("Offline"));
	await visit();
	api.activity.mockResolvedValue({
		items: [
			{
				workspaceId: "team",
				seq: 2,
				title: "Budget",
				entityId: "a/b",
				kind: "output",
				actor: { kind: "user", id: "sam" },
			},
		],
		next: null,
	});
	await visit("sam");
	expect(host.textContent).toBe("Catch up");
	api.activity.mockResolvedValueOnce({
		items: [
			{ workspaceId: "other", seq: 9, title: "Other", entityId: "other" },
		],
		next: null,
	});
	await visit("alex", "other");
	expect(host.textContent).toBe("Catch up");
	await visit();
	expect(host.querySelector("button")?.textContent).toBe("Catch up · 1");
	expect(host.querySelector('[aria-label="Since your last visit"]')).toBeNull();
	const updated = (await openChanges()).querySelector("a");
	expect(updated?.getAttribute("href")).toBe("/outputs/a%2Fb");
	expect(updated?.textContent).toBe("Updated · Budget");
	await visit();
	expect(host.textContent).toBe("Catch up");
});

it("skips own uploads and messages while counting a teammate's earlier edit and message", async () => {
	const output = {
		workspaceId: "team",
		kind: "output",
		entityId: "budget",
		title: "Budget",
	};
	const message = { workspaceId: "team", kind: "run", conversationId: "chat" };
	const own = [
		{ ...output, seq: 4, actor: { kind: "user", id: "member-alex" } },
		{ ...message, seq: 3, actor: { kind: "user", id: "alex" } },
	];
	const peers = [
		{ ...output, seq: 2, actor: { kind: "user", id: "sam" } },
		{ ...message, seq: 1, actor: { kind: "user", id: "sam" } },
	];
	const state = {
		...initial,
		conversations: [
			{ id: "chat", title: "Planning", lastTurnAt: at, updatedAt: at },
		],
	};
	api.activity.mockResolvedValue({ items: [], next: null });
	await visit("alex", "team", state);
	api.activity.mockResolvedValue({ items: [...own, ...peers], next: null });
	await visit("alex", "team", state);
	expect(host.querySelector("button")?.getAttribute("aria-label")).toBe(
		"Catch up · 2",
	);
	const changes = await openChanges();
	expect(
		[...changes.querySelectorAll("li")].map((row) => row.textContent),
	).toEqual(["Updated · Budget", "1 new message · Planning"]);
	api.activity.mockResolvedValue({
		items: own.map((row) => ({ ...row, seq: row.seq + 4 })),
		next: null,
	});
	await visit("alex", "team", state);
	expect(host.querySelector("button")?.getAttribute("aria-label")).toBe(
		"Catch up",
	);
	expect(await openChanges()).toBeNull();
});

it("links new decisions and all changed tasks using current runs after a tab returns", async () => {
	const start = {
		type: "turn.started",
		conversationId: "chat",
		turnId: "t",
		seq: 1,
		at,
		text: "Plan",
		authorKind: "person",
		authorId: "alex",
	} as const;
	const ids = ["one", "two", "three", "mine"];
	const state = applyWorkspaceChatEvents(initial, [
		start,
		...ids.map((id, i) => ({
			...start,
			seq: i + 2,
			type: "work.card" as const,
			card: {
				workItemId: id,
				title: "Old title",
				disposition: "accepted",
				attempt: null,
				waiting: null,
				check: null,
				landed: false,
			},
		})),
	]);
	api.activity.mockResolvedValue({ items: [], next: null });
	api.listReadinessProjection.mockResolvedValue({
		data: ids.map((id) => ({
			workItem: { id, title: id },
			readiness: { state: "already_running" },
		})),
	});
	const runs = (states: string[]) => ({
		pages: states.map((runtimeState, i) => ({
			workItemId: ids[i],
			data: [{ id: "attempt", runtimeState }],
		})),
	});
	api.listAttemptCliProjection.mockResolvedValue(
		runs(ids.map(() => "running")),
	);
	await visit("alex", "team", state);
	const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
	try {
		act(() => {
			document.dispatchEvent(new Event("visibilitychange"));
		});
		api.listAttemptCliProjection.mockResolvedValue(
			runs(["queued", "waiting", "failed", "failed"]),
		);
		api.listActivity.mockImplementation(async ({ workItemId }) => ({
			events: [
				{
					authorType: workItemId === "mine" ? "user" : "external_agent",
					authorId: workItemId === "mine" ? "member-alex" : "runner",
					createdAt: new Date(Date.now() + 1_000).toISOString(),
				},
			],
		}));
		await act(async () =>
			root.render(
				<Brief
					key={visitNumber}
					workspaceId="team"
					viewerId="alex"
					state={{
						...state,
						conversations: [
							{ id: "other", title: "Review", lastTurnAt: at, updatedAt: at },
						],
						waiting: [
							{
								conversationId: "other",
								approvalId: "ask",
								title: "Review",
								stepId: "step",
								requestedAt: at,
								reason: "Check",
								decision: null,
							},
						],
					}}
				/>,
			),
		);
		expect(host.textContent).toBe("Catch up");
		hidden.mockReturnValue(false);
		await act(async () => {
			document.dispatchEvent(new Event("visibilitychange"));
		});
		expect(host.textContent).toContain("Catch up · 4");
		const changes = await openChanges();
		expect(changes.querySelectorAll("li")).toHaveLength(3);
		act(() =>
			changes
				.querySelector<HTMLButtonElement>('button[aria-expanded="false"]')!
				.click(),
		);
		expect(changes.querySelector('[href="/work/items/three"]')).not.toBeNull();
		expect(changes.querySelector('[href="/work/items/two"]')?.textContent).toBe(
			"Stalled · two",
		);
		expect(changes.querySelector('[href="/work/items/one"]')?.textContent).toBe(
			"Queued · one",
		);
		act(() => changes.querySelector<HTMLButtonElement>("li button")!.click());
		expect(select).toHaveBeenCalledWith("other");
	} finally {
		hidden.mockRestore();
	}
});

it("counts a reply from while the person was away, not one they watched", async () => {
	const reply = (turnId: string, seq: number) => ({
		workspaceId: "team",
		kind: "run",
		conversationId: "chat",
		entityId: turnId,
		seq,
		actor: { kind: "service", id: "workspace_object" },
	});
	const answered = (turnId: string, seq: number) =>
		[
			{
				type: "turn.started",
				conversationId: "chat",
				turnId,
				seq,
				at,
				text: "Ask",
				authorKind: "person",
				authorId: "alex",
			},
			{
				type: "assistant.done",
				conversationId: "chat",
				turnId,
				seq: seq + 1,
				at,
				messageId: turnId,
				text: "Done",
			},
		] as const;
	const listed = {
		...initialWorkspaceChatState("chat"),
		conversations: [
			{ id: "chat", title: "Planning", lastTurnAt: at, updatedAt: at },
		],
	};
	api.activity.mockResolvedValue({ items: [], next: null });
	await visit("alex", "team", listed);
	const watched = applyWorkspaceChatEvents(listed, [...answered("seen", 1)]);
	// The same visit stays open while the reply finishes.
	await act(async () =>
		root.render(
			<Brief
				key={visitNumber}
				workspaceId="team"
				viewerId="alex"
				state={watched}
			/>,
		),
	);
	const away = applyWorkspaceChatEvents(watched, [...answered("away", 3)]);
	api.activity.mockResolvedValue({
		items: [reply("away", 2), reply("seen", 1)],
		next: null,
	});
	await visit("alex", "team", away);
	expect(host.querySelector("button")?.getAttribute("aria-label")).toBe(
		"1 new message",
	);
});
