import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { initialWorkspaceChatState } from "@/lib/workspace-chat-state";
import { applyWorkspaceChatEvents } from "@/lib/workspace-chat-turn-events";
import { WorkspaceChatReturn } from "./workspace-chat-return";

const api = vi.hoisted(() => ({
	activity: vi.fn(),
	listReadinessProjection: vi.fn(),
	listAttemptCliProjection: vi.fn(),
}));
vi.mock("@/lib/api", () => ({
	osApi: { osWorkspaces: { workspaces: api }, workItems: api },
}));

const host = document.createElement("div");
const select = vi.fn();
const at = "2026-12-20T12:00:00.000Z";
const initial = initialWorkspaceChatState("chat");
let root = createRoot(host);
let visitNumber = 0;
async function visit(viewerId = "alex", workspaceId = "team", state = initial) {
	await act(async () =>
		root.render(
			<WorkspaceChatReturn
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
	expect(host.textContent).toBe("");
	api.activity.mockResolvedValueOnce({
		items: [
			{ workspaceId: "other", seq: 9, title: "Other", entityId: "other" },
		],
		next: null,
	});
	await visit("alex", "other");
	expect(host.textContent).toBe("");
	await visit();
	expect(host.querySelector("a")?.getAttribute("href")).toBe("/outputs/a%2Fb");
	await visit();
	expect(host.textContent).toBe("");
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
				<WorkspaceChatReturn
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
		expect(host.textContent).toBe("");
		hidden.mockReturnValue(false);
		await act(async () => {
			document.dispatchEvent(new Event("visibilitychange"));
		});
		expect(host.querySelectorAll("li")).toHaveLength(3);
		act(() =>
			[...host.querySelectorAll("button")]
				.find((button) => button.textContent === "Show all 5 changes")!
				.click(),
		);
		expect(host.querySelectorAll("a")).toHaveLength(4);
		expect(host.querySelector('[href="/work/items/two"]')?.textContent).toBe(
			"Stalled · two",
		);
		expect(host.querySelector('[href="/work/items/one"]')?.textContent).toBe(
			"Queued · one",
		);
		act(() =>
			host
				.querySelector("li button")!
				.dispatchEvent(new MouseEvent("click", { bubbles: true })),
		);
		expect(select).toHaveBeenCalledWith("other");
	} finally {
		hidden.mockRestore();
	}
});
