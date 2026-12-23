import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { initialWorkspaceChatState } from "@/lib/workspace-chat-state";
import { applyWorkspaceChatEvents } from "@/lib/workspace-chat-turn-events";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { WorkspaceChatBrief } from "./workspace-chat-brief";

const api = vi.hoisted(() => ({
	readBrief: async () => new Promise<never>(() => {}),
	activity: vi.fn(),
	listReadinessProjection: vi.fn(),
	listAttemptCliProjection: vi.fn(),
}));
vi.mock("@/lib/api", () => ({
	osApi: { osWorkspaces: { workspaces: api }, workItems: api },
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
	select,
}: {
	workspaceId: string;
	viewerId: string;
	state: typeof initial;
	select: (id: string) => void;
}) {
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
	expect(
		document.querySelector('[aria-label="Since your last visit"]'),
	).toBeNull();
	await act(async () => host.querySelector("button")!.click());
	return document.querySelector<HTMLElement>(
		'[role="dialog"] [aria-label="Since your last visit"]',
	)!;
}
let root = createRoot(host);
let visitNumber = 0;
async function visit(viewerId = "alex", workspaceId = "team", state = initial) {
	await act(async () =>
		root.render(
			<Brief
				key={++visitNumber}
				workspaceId={workspaceId}
				viewerId={viewerId}
				state={state}
				select={select}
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
		items: [{ workspaceId: "team", seq: 2, title: "Brief", entityId: "a/b" }],
		next: null,
	});
	await visit("sam");
	expect(host.textContent).toBe("Brief");
	api.activity.mockResolvedValueOnce({
		items: [
			{ workspaceId: "other", seq: 9, title: "Other", entityId: "other" },
		],
		next: null,
	});
	await visit("alex", "other");
	expect(host.textContent).toBe("Brief");
	await visit();
	expect(host.textContent).toContain("Updated · Brief");
	expect((await openChanges()).querySelector("a")?.getAttribute("href")).toBe(
		"/outputs/a%2Fb",
	);
	await visit();
	expect(host.textContent).toBe("Brief");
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
	const ids = ["one", "two", "three", "four"];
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
			runs(["queued", "waiting", "failed", "paused"]),
		);
		await act(async () =>
			root.render(
				<Brief
					key={visitNumber}
					workspaceId="team"
					viewerId="alex"
					select={select}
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
		expect(host.textContent).toBe("Brief");
		hidden.mockReturnValue(false);
		await act(async () => {
			document.dispatchEvent(new Event("visibilitychange"));
		});
		expect(host.textContent).toContain("Catch up · 5");
		const changes = await openChanges();
		expect(changes.querySelectorAll("li")).toHaveLength(3);
		act(() =>
			[...changes.querySelectorAll("button")]
				.find((button) => button.textContent === "Show all 5 changes")!
				.click(),
		);
		expect(changes.querySelectorAll("a")).toHaveLength(4);
		expect(changes.querySelector('[href="/work/items/two"]')?.textContent).toBe(
			"Stalled · two",
		);
		expect(changes.querySelector('[href="/work/items/one"]')?.textContent).toBe(
			"Queued · one",
		);
		act(() =>
			changes
				.querySelector("li button")!
				.dispatchEvent(new MouseEvent("click", { bubbles: true })),
		);
		expect(select).toHaveBeenCalledWith("other");
	} finally {
		hidden.mockRestore();
	}
});
