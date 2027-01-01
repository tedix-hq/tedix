import {
	creditLimitMessage,
	runtimeInferenceDenialMessage,
} from "@tedix/api-contract/schemas/runtime-entitlements";
import { EditorView } from "@codemirror/view";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
	onlineManager,
	QueryClient,
	QueryClientProvider,
} from "@tanstack/react-query";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	onTestFinished,
	vi,
} from "vite-plus/test";
import type {
	createWorkspaceChatClient,
	WorkspaceChatClient,
	WorkspaceChatSnapshot,
} from "@/lib/workspace-chat-client";
import type { WorkspaceChatLedgerEvent } from "@/lib/workspace-chat-protocol";
import { applyWorkspaceChatEvents } from "@/lib/workspace-chat-turn-events";
import { initialWorkspaceChatState } from "@/lib/workspace-chat-state";
import { composerFormattingSetting } from "@/lib/browser-setting";
import { writeWorkspaceChatDraft } from "@/lib/workspace-chat-draft";
import type { ConversationWorkCard } from "@tedix/api-contract/schemas/workspace-work-chat";
import {
	conversationWorkReport,
	type WorkChange,
} from "../../../workspace-do/src/conversation-work-report";
// Turns above the newest ones are drawn in quiet moments; here, at once.
vi.stubGlobal(
	"requestIdleCallback",
	vi.fn((run: () => void) => {
		run();
		return 0;
	}),
);
vi.stubGlobal("cancelIdleCallback", () => {});
const startRead = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api", async (original) => ({
	...(await original<typeof import("@/lib/api")>()),
	osDirectReadApi: { osWorkspaces: { conversations: { startRead } } },
}));
const notifyChatPosted = vi.hoisted(() => vi.fn());
vi.mock("@/lib/workspace-chat-notify", async (original) => ({
	...(await original<typeof import("@/lib/workspace-chat-notify")>()),
	notifyChatPosted,
}));
const uploadWorkspaceChatFile = vi.hoisted(() =>
	vi.fn(async (_workspace: string, file: File) => ({
		resourceId: "photo",
		filename: file.name,
		mimeType: file.type,
	})),
);
vi.mock("@/lib/workspace-file-upload", async (original) => ({
	...(await original<typeof import("@/lib/workspace-file-upload")>()),
	uploadWorkspaceChatFile,
}));
vi.mock("@/lib/use-chat-model-preference", async (original) => ({
	...(await original<typeof import("@/lib/use-chat-model-preference")>()),
	useChatModelPreference: () => ({
		modelRef: null,
		settled: true,
		save: () => {},
	}),
}));
import { recordChatCompare } from "@/lib/chat-compare";
import { WorkspaceChat, type WorkspaceChatProps } from "./workspace-chat";
import {
	LinkedWorkCard,
	reportPredatesStatus,
} from "./workspace-chat-linked-work";
import { WorkspaceChatMessageFiles } from "./workspace-chat-message-files";
import {
	modelCatalogQueryOptions,
	runtimeEntitlementsQueryOptions,
} from "@/lib/query-options/tedis";
import {
	operationalContextQueryOptions,
	userPreferencesQueryOptions,
} from "@/lib/query-options/admin";
import { DEFAULT_OS_USER_PREFERENCES } from "@tedix/api-contract/schemas/user-settings";
import { myCreditsQueryOptions } from "@/lib/query-options/billing";
import {
	canvasOutputsQueryOptions,
	workspaceWorkOfferProjectsQueryOptions,
} from "@/lib/query-options/workspaces";
import { osQuery } from "@/lib/os-query-options";
import { validateChatSearch } from "@/lib/canvas-search";
import { WorkspaceChatAutomationRuns } from "./workspace-chat-automation-runs";
import { ChatPanelContext, type ChatPanel } from "./chat-panel-context";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

/** A client whose snapshot the test drives by hand. */
function fakeClient(conversationId: string | null) {
	let snapshot: WorkspaceChatSnapshot = {
		state: initialWorkspaceChatState(conversationId),
		connection: { phase: "open", since: 0 },
		catchingUp: false,
	};
	const listeners = new Set<() => void>();
	const calls: unknown[] = [];
	const client: WorkspaceChatClient = {
		getSnapshot: () => snapshot,
		getConversationId: () => snapshot.state.conversationId,
		subscribe(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		sendTurn(input) {
			calls.push(["sendTurn", input]);
			if (input.resumeWorkItemId)
				set({
					state: {
						...snapshot.state,
						pendingSend: {
							clientTurnId: "client-turn",
							text: input.text,
							sentAt: 0,
						},
					},
				});
			return "client-turn";
		},
		decideApproval(approvalId, decision) {
			calls.push(["decideApproval", approvalId, decision]);
		},
		dismissApprovalNotice() {},
		setApprovalMode() {},
		decideApprovals(approvalIds, decision) {
			calls.push(["decideApprovals", approvalIds, decision]);
		},
		cancelTurn(turnId) {
			calls.push(["cancelTurn", turnId]);
		},
		changeQueuedMessage: () => false,
		trackWork(offerId, doneWhen, projectId) {
			calls.push(["trackWork", offerId, doneWhen, projectId]);
			return true;
		},
		selectInvestigationOffer(offerId) {
			calls.push(["selectInvestigationOffer", offerId]);
			return true;
		},
		changeHistory(action, turnId) {
			calls.push(["changeHistory", action, turnId]);
			return Promise.resolve(conversationId ?? "");
		},
		changeConversation(change) {
			calls.push(["changeConversation", change]);
		},
		loadEarlier() {
			calls.push(["loadEarlier"]);
		},
		forceDrop() {},
		retry() {
			calls.push(["retry"]);
		},
		close() {
			calls.push(["close"]);
		},
	};
	const set = (patch: Partial<WorkspaceChatSnapshot>) => {
		snapshot = { ...snapshot, ...patch };
		for (const listener of listeners) listener();
	};
	const feed = (events: WorkspaceChatLedgerEvent[]) =>
		set({ state: applyWorkspaceChatEvents(snapshot.state, events) });
	const createClient: typeof createWorkspaceChatClient = () => client;
	return { calls, set, feed, createClient, getSnapshot: client.getSnapshot };
}

const at = "2026-11-07T12:00:00.000Z";
const started: WorkspaceChatLedgerEvent = {
	seq: 1,
	at,
	conversationId: "c1",
	type: "turn.started",
	turnId: "t1",
	text: "How many challenges are open?",
	authorId: "p",
	authorKind: "person",
};

let host: HTMLDivElement;
let root: Root;
let queryClient: QueryClient;

beforeEach(() => {
	// These drive the plain field; the formatted one has its own test.
	composerFormattingSetting.set("off");
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false, staleTime: Infinity } },
	});
	queryClient.setQueryData<unknown>(operationalContextQueryOptions().queryKey, {
		authority: { permissions: [] },
	});
});

afterEach(() => {
	act(() => root.unmount());
	host.remove();
	// Drafts are kept per conversation; one test's text must not prefill the next.
	sessionStorage.clear();
});

function mount(
	fake: ReturnType<typeof fakeClient>,
	firstUnread?: WorkspaceChatProps["firstUnread"],
	onStartSideChat?: WorkspaceChatProps["onStartSideChat"],
	props?: Partial<WorkspaceChatProps>,
	panel: ChatPanel | null = null,
) {
	act(() => {
		root.render(
			<QueryClientProvider client={queryClient}>
				<ChatPanelContext.Provider value={panel}>
					<WorkspaceChat
						conversationId="c1"
						createClient={fake.createClient}
						firstUnread={firstUnread}
						listOpen={false}
						onOpenList={() => {}}
						onSelectConversation={() => {}}
						onStartSideChat={onStartSideChat}
						workspaceId="ws-1"
						{...props}
					/>
				</ChatPanelContext.Provider>
			</QueryClientProvider>,
		);
	});
}

const sendTurns = (fake: ReturnType<typeof fakeClient>) =>
	fake.calls.filter((call) => Array.isArray(call) && call[0] === "sendTurn");

it("renders a burst of live steps without exceeding React's update depth", async () => {
	const fake = fakeClient("c1");
	fake.feed([started]);
	mount(fake);
	// Let each store notification commit before the next, without act draining
	// lower-priority effect updates between socket deliveries.
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", false);
	try {
		for (let seq = 2; seq <= 65; seq++) {
			fake.feed([
				{
					...started,
					seq,
					type: "step.started",
					stepId: String(seq),
					kind: "tool",
					label: `Step ${seq}`,
				},
			]);
			await Promise.resolve();
		}
		expect(host.textContent).toContain("Step 65");
	} finally {
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	}
});

it("opens one compact run row when the same reply also files the task", () => {
	const fake = fakeClient("c1");
	const open = vi.fn();
	const card: ConversationWorkCard = {
		workItemId: "desktop-task",
		title: "Review desktop menus",
		disposition: "accepted",
		attempt: null,
		landed: false,
		check: null,
		waiting: null,
	};
	fake.feed([
		started,
		{
			...started,
			seq: 2,
			type: "step.finished",
			stepId: "launch",
			tool: "work.startRun",
			status: "ok",
			durationMs: 10,
			result: JSON.stringify({ ...card, kind: "agent_run", executor: "codex" }),
		},
		{ ...started, seq: 3, type: "work.card", card },
		{
			...started,
			seq: 4,
			type: "work.card",
			card: { ...card, workItemId: "other-task", title: "Keep this task card" },
		},
	]);
	mount(fake, undefined, undefined, {}, { open, publish: vi.fn() });
	const rows = host.querySelectorAll('[data-slot="chat-agent-run"]');
	expect(rows).toHaveLength(1);
	const cards = host.querySelectorAll('[aria-label="Linked task"]');
	expect(cards).toHaveLength(1);
	expect(cards[0]?.textContent).toContain("Keep this task card");
	act(() => rows[0]!.querySelector("a")!.click());
	expect(open).toHaveBeenCalledExactlyOnceWith({
		kind: "run",
		id: card.workItemId,
		title: card.title,
		executor: "codex",
	});
});

it("offers a draft-only budget in a writable empty workspace chat", () => {
	const fake = fakeClient(null);
	const starter = () =>
		[...host.querySelectorAll("button")].find(
			(button) => button.textContent?.trim() === "Try a sample budget",
		);
	mount(fake, undefined, undefined, { conversationId: null, viewOnly: true });
	expect(starter()).toBeUndefined();
	mount(fake, undefined, undefined, { conversationId: null });
	act(() => starter()!.click());
	expect(host.querySelector("textarea")!.value).toContain("=SUM(B1:B3) in B4");
	expect(sendTurns(fake)).toEqual([]);
});

it.each([
	{ working: true, legacy: false },
	{ working: false, legacy: false },
	{ working: true, legacy: true },
	{ working: false, legacy: true },
])(
	"shows only the goal clear confirmation ($working, legacy: $legacy)",
	({ working, legacy }) => {
		const fake = fakeClient("c1");
		const clearStarted: WorkspaceChatLedgerEvent = {
			...started,
			seq: 3,
			turnId: "clear",
			text: "/goal clear",
			respondingTediId: "my-tedi",
			...(legacy ? {} : { goalClear: true }),
		};
		const goalCleared: WorkspaceChatLedgerEvent = {
			type: "goal.updated",
			seq: working ? 2 : 4,
			at,
			conversationId: "c1",
			turnId: working ? "t1" : "clear",
			goal: null,
			ended: "cleared",
		};
		const events: WorkspaceChatLedgerEvent[] = [
			started,
			...(working ? [goalCleared, clearStarted] : [clearStarted, goalCleared]),
		];
		if (legacy)
			events.push({
				type: "assistant.done",
				seq: 5,
				at,
				conversationId: "c1",
				turnId: "clear",
				messageId: "clear",
				text: "",
				model: "workspace-chat",
			});
		events.push({
			type: "turn.finished",
			seq: 6,
			at,
			conversationId: "c1",
			turnId: "clear",
			status: "done",
			durationMs: 0,
		});
		if (!legacy) {
			mount(fake);
			for (const event of events) {
				act(() => fake.feed([event]));
				expect(host.textContent).not.toContain("/goal clear");
			}
		} else {
			fake.feed(events);
			mount(fake);
		}
		expect(host.textContent?.match(/Goal cleared\./g)).toHaveLength(1);
		expect(host.textContent).not.toContain("/goal clear");
		expect(
			host.querySelector('[data-chat-turn-id="clear"] .workspace-chat-reply'),
		).toBeNull();
	},
);

it("formats as you type and sends the Markdown exactly as typed", async () => {
	composerFormattingSetting.set("on");
	// Browsers queue selection changes. happy-dom reports them in the middle
	// of the editor's own update, which the editor refuses. It also calls
	// dispatchEvent again for each phase; queueing those would never end.
	const dispatch = document.dispatchEvent.bind(document);
	const queued = vi
		.spyOn(document, "dispatchEvent")
		.mockImplementation((event) => {
			if (event.type !== "selectionchange" || event.eventPhase !== 0)
				return dispatch(event);
			setTimeout(() => dispatch(event));
			return true;
		});
	onTestFinished(() => queued.mockRestore());
	const fake = fakeClient("c1");
	mount(fake);
	const content = await vi.waitFor(async () => {
		await act(async () => {});
		const found = host.querySelector<HTMLElement>(".cm-content");
		expect(found).not.toBeNull();
		return found!;
	}, 10_000);
	const view = EditorView.findFromDOM(content)!;
	const type = (text: string) =>
		act(async () => view.dispatch(view.state.replaceSelection(text)));
	const press = (key: string, shiftKey = false) =>
		act(async () => {
			content.dispatchEvent(
				new KeyboardEvent("keydown", {
					key,
					shiftKey,
					bubbles: true,
					cancelable: true,
				}),
			);
		});
	await type("- **one**");
	await press("Enter", true);
	await type("two");
	await press("Enter", true);
	await press("Enter", true);
	await type("```");
	await press("Enter");
	await type("run()");
	await press("Enter");
	expect(sendTurns(fake)).toEqual([]);
	await press("ArrowDown");
	await act(async () =>
		host.querySelector<HTMLButtonElement>('[aria-label="Send"]')!.click(),
	);
	expect(sendTurns(fake)).toEqual([
		[
			"sendTurn",
			expect.objectContaining({
				text: "- **one**\n- two\n```\nrun()\n\n```",
			}),
		],
	]);
	// The editor loads on demand, which takes seconds on a cold machine.
}, 15_000);

it("keeps the live browser mounted across player changes and removes it when the stream ends", () => {
	const fake = fakeClient("c1");
	fake.feed([started]);
	const state = fake.getSnapshot().state;
	fake.set({
		state: {
			...state,
			browserView: {
				type: "browser.view",
				conversationId: "c1",
				turnId: "t1",
				view: { host: "example.org", url: "about:blank" },
			},
		},
	});
	mount(fake);
	const frame = host.querySelector(
		'iframe[title="Live browser view of example.org"]',
	);
	expect(frame).toBeTruthy();
	const player = frame!.closest("section")!;
	expect(player.closest(".workspace-chat-thread")).toBeNull();
	for (const label of [
		"Expand browser",
		"Restore floating browser",
		"Minimize browser",
	]) {
		act(() =>
			player
				.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!
				.click(),
		);
	}
	expect(player.hidden).toBe(true);
	act(() =>
		Array.from(host.querySelectorAll("button"))
			.find((b) => b.textContent?.includes("Show browser"))!
			.click(),
	);
	expect(player.hidden).toBe(false);
	expect(host.querySelector("iframe")).toBe(frame);
	act(() => fake.set({ state }));
	expect(frame!.isConnected).toBe(false);
});

it("routes a new private /read directly even with a pinned agent", async () => {
	const fake = fakeClient(null);
	const opened = vi.fn();
	writeWorkspaceChatDraft(
		"ws-1",
		null,
		'/read twilio.twilio__search {"query":"message","limit":1}',
	);
	startRead.mockResolvedValueOnce({ conversationId: "read-1" });
	mount(fake, undefined, undefined, {
		conversationId: null,
		tediId: "cto",
		onDirectReadCreated: opened,
	});
	await act(async () =>
		host.querySelector<HTMLButtonElement>('[aria-label="Send"]')!.click(),
	);
	await vi.waitFor(() => expect(opened).toHaveBeenCalledOnce());
	expect(opened).toHaveBeenCalledWith("read-1");
	expect(startRead).toHaveBeenCalledWith(
		expect.objectContaining({
			appSlug: "twilio",
			toolName: "twilio__search",
			arguments: { query: "message", limit: 1 },
		}),
	);
	expect(sendTurns(fake)).toEqual([]);
});

it("selects the linked task once while sending and clears it when the workspace changes", () => {
	const fake = fakeClient("c1");
	const other = fakeClient("c1");
	const createClient: typeof createWorkspaceChatClient = (options) =>
		(options.workspaceId === "ws-1" ? fake : other).createClient(options);
	act(() =>
		fake.feed([
			started,
			{
				type: "work.card",
				seq: 2,
				at,
				conversationId: "c1",
				turnId: "t1",
				card: {
					workItemId: "paging-task",
					title: "Review paging",
					disposition: "accepted",
					attempt: null,
					landed: false,
					check: null,
					waiting: null,
				},
			},
			{
				type: "turn.finished",
				seq: 3,
				at,
				conversationId: "c1",
				turnId: "t1",
				status: "done",
				durationMs: 100,
			},
		]),
	);
	mount(fake, undefined, undefined, { createClient });
	const resume = [...host.querySelectorAll("button")].find(
		(button) => button.textContent === "Resume in chat",
	)!;
	act(() => {
		resume.click();
		resume.click();
	});
	expect(sendTurns(fake)).toEqual([
		[
			"sendTurn",
			{ text: "Resume linked task", resumeWorkItemId: "paging-task" },
		],
	]);
	mount(other, undefined, undefined, { createClient, workspaceId: "ws-2" });
	expect(host.textContent).not.toContain("Resume in chat");
	expect(sendTurns(other)).toEqual([]);
});

describe("LinkedWorkCard", () => {
	it("does not show a queue for a proposed task, even on an old stored card", () => {
		act(() =>
			root.render(
				<LinkedWorkCard
					card={{
						workItemId: "proposal",
						title: "Review the shortlist",
						disposition: "proposed",
						attempt: null,
						landed: false,
						check: null,
						waiting: null,
						status: {
							workItemId: "proposal",
							attemptId: null,
							state: "queued",
							outcome: null,
							reason: null,
							progress: null,
							progressAt: null,
							observedAt: at,
							explanation: "Work is waiting to be accepted.",
							nextAction: "Open Work",
							delivery: null,
							availableSlots: null,
						},
					}}
				/>,
			),
		);
		expect(host.textContent).toContain("Waiting for acceptance");
		expect(host.textContent).not.toContain("Queued");
	});

	it("distinguishes a closed Work Item with an unverified landing from one with a passed Check", () => {
		const card = {
			workItemId: "desktop-task",
			title: "Review desktop menus",
			disposition: "completed",
			attempt: {
				id: "attempt-one",
				state: "finished",
				outcome: "landed_unverified",
			},
			landed: true,
			check: null,
			waiting: null,
		};

		act(() => root.render(<LinkedWorkCard card={card} />));
		expect(host.textContent).toContain("Work closed");
		expect(host.querySelector('[role="status"]')?.textContent).toBe(
			"Change saved, not checked yet",
		);
		expect(host.textContent).not.toContain("Done");

		act(() =>
			root.render(
				<LinkedWorkCard
					card={{
						...card,
						check: "pass",
						status: {
							workItemId: card.workItemId,
							attemptId: card.attempt.id,
							state: "terminal",
							outcome: "landed_unverified",
							reason: null,
							progress: null,
							progressAt: null,
							observedAt: "2026-12-23T11:05:00.000Z",
							explanation:
								"The change reached main and is waiting for verification.",
							nextAction: "Open Work",
							delivery: null,
							availableSlots: null,
						},
					}}
				/>,
			),
		);
		expect(host.textContent).toContain("Done");
		expect(host.querySelector('[role="status"]')?.textContent).toBe(
			"Change saved",
		);
		expect(host.textContent).toContain("Check · Passed");
		expect(host.textContent).not.toContain("waiting for verification");

		const finished = (delivery: "failed" | null) =>
			act(() =>
				root.render(
					<LinkedWorkCard
						card={{
							...card,
							disposition: "completed",
							landed: false,
							check: null,
							waiting: null,
							status: {
								workItemId: card.workItemId,
								attemptId: card.attempt.id,
								state: "terminal",
								outcome: "succeeded",
								reason: null,
								progress: "The run recorded its outcome",
								progressAt: "2026-12-23T11:00:00.000Z",
								observedAt: "2026-12-23T11:05:00.000Z",
								explanation: "Status explanation",
								nextAction: "Open Work",
								delivery,
								availableSlots: null,
							},
						}}
					>
						The whole answer
					</LinkedWorkCard>,
				),
			);
		finished(null);
		expect(host.textContent).toBe(`${card.title}DoneThe whole answer`);
		finished("failed");
		expect(host.textContent).toContain("Status explanation");
		expect(host.textContent).toContain("Chat delivery failed.");
	});

	it("marks Work updates written before a lease expired as earlier", () => {
		const status = {
			workItemId: "desktop-task",
			attemptId: "attempt-one",
			state: "blocked" as const,
			outcome: null,
			progress: "The lease expired",
			progressAt: "2026-12-23T11:00:00.000Z",
			observedAt: "2026-12-23T11:05:00.000Z",
			reason: "lease_expired" as const,
			explanation: "The runner’s lease expired.",
			nextAction:
				"Check Work for a result or a newer run before starting again.",
			delivery: null,
			availableSlots: null,
		};
		const card = {
			workItemId: "desktop-task",
			title: "Review desktop menus",
			disposition: "accepted",
			attempt: { id: "attempt-one", state: "expired", outcome: null },
			landed: false,
			check: null,
			waiting: null,
			status,
		};
		expect(reportPredatesStatus(card, "2026-12-23T10:50:00.000Z")).toBe(true);
		expect(reportPredatesStatus(card, "2026-12-23T11:01:00.000Z")).toBe(false);
		expect(
			reportPredatesStatus(
				{ ...card, status: { ...status, state: "running", reason: null } },
				"2026-12-23T10:50:00.000Z",
			),
		).toBe(false);
	});
});

it("links each past automation run to its own answer and retries only the failed run", () => {
	const workspaceId = "355fa208-df58-4ccc-9a2e-686d064f2426";
	const id = "e0d42955-c6ec-4506-81d4-cd8b6fdb21e1";
	const failedId = `chat-schedule:${id}:1798480000000`;
	const completedId = `chat-schedule:${id}:1798476400000`;
	const retry = vi.fn();
	act(() =>
		root.render(
			<WorkspaceChatAutomationRuns
				workspaceId={workspaceId}
				conversationId="c1"
				busy={false}
				onRetry={retry}
				item={{
					id,
					kind: "task",
					text: "Check the count",
					repeatMinutes: 60,
					nextRunAt: null,
					paused: true,
					pastRuns: [
						{
							turnId: failedId,
							startedAt: at,
							status: "failed",
							reason: "The model took too long to answer.",
						},
						{ turnId: completedId, startedAt: at, status: "completed" },
					],
				}}
			/>,
		),
	);
	const button = (label: string) =>
		[...host.querySelectorAll("button")].find(
			(element) => element.textContent === label,
		);
	act(() => button("Past runs")!.click());
	expect(host.textContent).toContain("The model took too long to answer.");
	expect(host.textContent).toContain("Completed");
	const links = [...host.querySelectorAll("a")].map((link) => ({
		label: link.textContent,
		destination: validateChatSearch(
			Object.fromEntries(new URL(link.href).searchParams),
		),
	}));
	expect(links).toEqual([
		{
			label: "Open failed run",
			destination: {
				workspace: workspaceId,
				conversation: `ws:${workspaceId}:c1`,
				message: failedId,
			},
		},
		{
			label: "Open answer",
			destination: {
				workspace: workspaceId,
				conversation: `ws:${workspaceId}:c1`,
				message: completedId,
			},
		},
	]);
	act(() => button("Resume and run again")!.click());
	expect(retry).toHaveBeenCalledExactlyOnceWith(failedId);
});

describe("WorkspaceChat", () => {
	it.each([true, false])(
		"groups a task's runner losses and restarts, live and after reload (linked card: %s)",
		(linked) => {
			const accepted: ConversationWorkCard = {
				workItemId: "task",
				title: "Menus",
				disposition: "accepted",
				attempt: null,
				waiting: null,
				landed: false,
				check: null,
			};
			const launch: WorkspaceChatLedgerEvent[] = [
				started,
				...(linked
					? [{ ...started, seq: 2, type: "work.card" as const, card: accepted }]
					: []),
			];
			const cards = new Map<string, ConversationWorkCard>();
			/** One update as the workspace writes it: the real report, any reply. */
			const update = (
				minute: number,
				change: WorkChange["data"]["change"],
				reply: string,
				patch: Partial<ConversationWorkCard> = {},
				workItemId = "task",
			): WorkspaceChatLedgerEvent[] => {
				const turnId = `work-report:${minute}`;
				const at = `2026-11-07T12:${String(minute).padStart(2, "0")}:00.000Z`;
				const stamp = { turnId, at, conversationId: "c1" };
				const previous = cards.get(workItemId) ?? { ...accepted, workItemId };
				const card = { ...previous, ...patch };
				cards.set(workItemId, card);
				const outcome = card.attempt?.outcome ?? null;
				return [
					{
						...started,
						...stamp,
						seq: minute * 10,
						displayText: "Work update",
						runReport: { workItemId, title: card.title },
						text: conversationWorkReport(
							[
								{
									eventId: turnId,
									timestamp: at,
									data: {
										organization_id: "org",
										work_item_id: workItemId,
										change,
										disposition: null,
										attempt_id: card.attempt?.id ?? null,
										attempt_outcome: outcome,
									},
								},
							],
							{ card: previous },
							{
								card,
								details: {
									attemptSummary: outcome === "succeeded" ? "Done." : null,
									checkFindings: null,
								},
							},
						).message,
					},
					{
						...stamp,
						seq: minute * 10 + 1,
						type: "assistant.done",
						messageId: turnId,
						text: reply,
					},
					{
						...stamp,
						seq: minute * 10 + 2,
						type: "turn.finished",
						status: "done",
						durationMs: 0,
					},
				];
			};
			const run = (id: string, state = "running", outcome?: string) => ({
				attempt: { id, state, outcome: outcome ?? null },
			});
			const first = [
				...launch,
				...update(1, "attempt_started", "The first run began.", run("one")),
				...update(2, "lane_stale", "The runner went quiet."),
			];
			const expired = update(
				3,
				"attempt_expired",
				"The first run timed out.",
				run("one", "expired", "expired"),
			);
			const repeated = [
				...update(4, "attempt_started", "Other work began.", run("x"), "other"),
				...update(5, "attempt_started", "A second run began.", run("two")),
				...update(6, "lane_stale", "Quiet once more."),
				...update(
					7,
					"attempt_expired",
					"The second run timed out.",
					run("two", "expired", "expired"),
				),
				...update(8, "attempt_started", "A third run began.", run("three")),
			];
			const later: WorkspaceChatLedgerEvent[] = [
				{
					...started,
					seq: 85,
					turnId: "human",
					at: "2026-11-07T12:08:30.000Z",
					text: "Show me the deployment.",
				},
				...update(9, "lane_stale", "Quiet after your message."),
				...update(10, "lane_stale", "A decision is needed.", {
					waiting: { prompt: "Choose a release." },
				}),
				...update(11, "lane_stale", "Quiet after the decision."),
				...update(12, "attempt_settled", "The report is ready.", {
					...run("three", "finished", "succeeded"),
				}),
			];
			const buttons = () =>
				[...host.querySelectorAll("button")].filter((button) =>
					/^\d repeated updates?/.test(button.textContent ?? ""),
				);
			const live = fakeClient("c1");
			live.feed(first);
			mount(live);
			expect(buttons()).toHaveLength(0);
			act(() => live.feed(expired));
			expect(buttons()[0]?.textContent).toMatch(
				/^1 repeated update · Latest: run expired, /,
			);
			act(() => buttons()[0]?.click());
			expect(host.textContent).toContain("The first run timed out.");
			act(() => live.feed(repeated));
			expect(buttons()).toHaveLength(1);
			expect(buttons()[0]?.textContent).toMatch(
				/^5 repeated updates · Latest: run restarted, /,
			);
			expect(buttons()[0]?.getAttribute("aria-expanded")).toBe("true");
			expect(host.textContent).toContain("A third run began.");
			act(() => live.feed(later));

			act(() => root.unmount());
			root = createRoot(host);
			const reload = fakeClient("c1");
			reload.feed([...first, ...expired, ...repeated, ...later]);
			mount(reload);
			expect(buttons()).toHaveLength(1);
			expect(buttons()[0]?.getAttribute("aria-expanded")).toBe("false");
			// An update that is not on the task's card stays below a message.
			expect(buttons()[0]?.textContent).toMatch(linked ? /^6 / : /^5 /);
			expect(host.textContent?.includes("Quiet after your message.")).toBe(
				!linked,
			);
			for (const folded of [
				"The first run timed out.",
				"A second run began.",
				"Quiet once more.",
				"The second run timed out.",
				"A third run began.",
			])
				expect(host.textContent).not.toContain(folded);
			for (const visible of [
				"The first run began.",
				"The runner went quiet.",
				"Other work began.",
				"Show me the deployment.",
				"A decision is needed.",
				"Quiet after the decision.",
				"The report is ready.",
			])
				expect(host.textContent).toContain(visible);
			expect(reload.getSnapshot().state.turns).toEqual(
				live.getSnapshot().state.turns,
			);
		},
	);

	it("replaces the blocked investigation with the read-only search status and reply", () => {
		const fake = fakeClient("c1");
		const offerId = "file-search";
		const replyTurnId = `investigation-offer-reply:${offerId}`;
		const reason = "Shell access requires approval.";
		fake.set({ state: { ...fake.getSnapshot().state, viewerId: "p" } });
		fake.feed([
			started,
			{
				seq: 2,
				at,
				conversationId: "c1",
				type: "investigation.blocked",
				turnId: "t1",
				reasonCode: "approval_required",
				reason,
				offer: { offerId, machine: "Studio" },
			},
		]);
		mount(fake);

		const select = host.querySelector<HTMLButtonElement>(
			'[data-testid="workspace-chat-investigation-read-only"]',
		)!;
		expect(host.textContent).toContain(reason);
		expect(host.textContent).toContain("no later result will arrive");
		act(() => select.click());
		expect(fake.calls).toContainEqual(["selectInvestigationOffer", offerId]);
		expect(host.textContent).toContain("Starting the read-only search");
		expect(host.textContent).not.toContain(reason);

		act(() =>
			fake.feed([
				{ ...started, seq: 3, turnId: replyTurnId, commandReport: true },
				{
					seq: 4,
					at,
					conversationId: "c1",
					type: "investigation.offer_selected",
					turnId: "t1",
					offerId,
					status: "started",
				},
			]),
		);
		expect(host.textContent).toContain(
			"Search started. Its reply follows below.",
		);
		expect(host.textContent).not.toContain("no later result will arrive");

		act(() =>
			fake.feed([
				{
					seq: 5,
					at,
					conversationId: "c1",
					type: "assistant.done",
					turnId: replyTurnId,
					messageId: "search-result",
					text: "Found the test script in package.json.",
				},
				{
					seq: 6,
					at,
					conversationId: "c1",
					type: "turn.finished",
					turnId: replyTurnId,
					status: "done",
					durationMs: 1000,
				},
			]),
		);
		expect(host.textContent).toContain("Reply ready.");
		expect(host.textContent).toContain(
			"Found the test script in package.json.",
		);
		expect(host.textContent).not.toContain("Background search didn't start");
		expect(host.textContent).not.toContain("Its reply follows below");
	});

	it("keeps the parent draft intact when starting a side chat", () => {
		const fake = fakeClient("c1");
		fake.feed([started]);
		const draft = "Keep this draft";
		writeWorkspaceChatDraft("ws-1", "c1", draft);
		const onStart = { start: vi.fn() };
		mount(fake, undefined, onStart);
		expect(sendTurns(fake)).toEqual([]);
		const start = host.querySelector<HTMLButtonElement>(
			'button[aria-label="Start side chat"]',
		)!;
		act(() => start.click());
		expect(onStart.start).toHaveBeenCalledOnce();
		expect(host.querySelector("textarea")?.value).toBe(draft);
		expect(sendTurns(fake)).toEqual([]);
	});

	it("shows stored approved context and unapproved lessons without sending a message", async () => {
		const fake = fakeClient("c1");
		const revision = { revision: 1, writtenAt: at, source: "workspace_object" };
		queryClient.setQueryData(
			osQuery.osWorkspaces.workspaces.readBrief.queryKey({
				input: { workspaceId: "ws-1" },
			}),
			{
				memoryMode: "manual",
				canManageMemory: false,
				memoryDigest: [],
				memoryLessons: [],
				memoryPolicy: null,
				activeLessonCount: 0,
				approvedBrief: {
					...revision,
					key: "area.brief",
					revisionId: "brief-1",
					value: "Keep keyboard navigation.",
				},
				approvedKeys: 1,
				pendingCount: 1,
				pending: [
					{
						...revision,
						key: "area.lesson.task-7",
						revisionId: "lesson-1",
						value: {
							lesson: "Restore minimized windows.",
							workItemId: "task-7",
						},
					},
				],
			},
		);
		mount(fake);
		await act(async () =>
			Array.from(document.querySelectorAll("button"))
				.find((button) => button.textContent === "Catch up · 1")!
				.click(),
		);
		// The window's parts load when it first opens.
		await vi.waitFor(async () => {
			await act(async () => {});
			expect(document.querySelector('[aria-label="Summary"]')).not.toBeNull();
		});
		expect(
			document.querySelector('[aria-label="Summary"]')?.textContent,
		).toContain("Keep keyboard navigation.");
		const health = document.querySelector(
			'[aria-label="Waiting for your review"]',
		);
		expect(health?.textContent).toContain("1 to review · 1 note in use");
		expect(health?.textContent).toContain("Restore minimized windows.");
		expect(health?.querySelector("a")?.getAttribute("href")).toBe(
			"/work/items/task-7",
		);
		expect(sendTurns(fake)).toEqual([]);
	});

	it("opens a workspace chat found only by its message and keeps archived search separate", async () => {
		const fake = fakeClient("c1");
		const select = vi.fn();
		const excerpt = "Reply with the word cobalt lantern.";
		const search = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
			Response.json([
				{
					id: "older-chat",
					title: "Acknowledgment",
					updatedAt: at,
					match: excerpt,
				},
			]),
		);
		onTestFinished(() => search.mockRestore());
		fake.set({
			state: {
				...fake.getSnapshot().state,
				conversationsLoaded: true,
				conversations: [
					{ id: "c1", title: "Shared planning", updatedAt: at, lastTurnAt: at },
					{
						id: "archived",
						title: "Cobalt lantern archive",
						archivedAt: at,
						updatedAt: at,
						lastTurnAt: at,
					},
				],
			},
		});
		mount(fake, undefined, undefined, {
			listOpen: true,
			onSelectConversation: select,
		});

		const input = host.querySelector<HTMLInputElement>(
			'input[aria-label="Search chats"]',
		)!;
		await act(async () => {
			Object.getOwnPropertyDescriptor(
				HTMLInputElement.prototype,
				"value",
			)!.set!.call(input, "Cobalt lantern");
			input.dispatchEvent(new Event("input", { bubbles: true }));
		});
		const result = await vi.waitFor(async () => {
			await act(async () => {});
			const row = host.querySelector('[data-conversation-id="older-chat"]');
			expect(row?.textContent).toContain(excerpt);
			return row!;
		});
		const requests = search.mock.calls.map(([address, options]) => {
			const url = new URL(String(address), window.location.href);
			return {
				path: url.pathname,
				params: [...url.searchParams],
				credentials: options?.credentials,
			};
		});
		expect(requests).toContainEqual({
			path: "/workspace/ws-1/chat",
			params: [["search", "cobalt lantern"]],
			credentials: "include",
		});
		expect(host.querySelector('[data-conversation-id="archived"]')).toBeNull();
		act(() => result.querySelector("button")!.click());
		expect(select).toHaveBeenCalledWith("older-chat");

		act(() =>
			[...host.querySelectorAll("button")]
				.find((button) => button.textContent === "Archived (1)")!
				.click(),
		);
		expect(
			host.querySelector('[data-conversation-id="older-chat"]'),
		).toBeNull();
		expect(
			host.querySelector('[data-conversation-id="archived"]')?.textContent,
		).toContain("Cobalt lantern archive");
	});

	it("catches up on unread chats and live linked tasks from the conversation list", async () => {
		const fake = fakeClient("c1");
		const select = vi.fn();
		fake.set({
			state: {
				...fake.getSnapshot().state,
				conversations: [
					{ id: "c1", title: "Shared planning", updatedAt: at, lastTurnAt: at },
					{
						id: "c2",
						title: "Review the brief",
						updatedAt: at,
						lastTurnAt: at,
						pendingApprovals: 1,
					},
				],
			},
		});
		const card = {
			workItemId: "desktop-task",
			title: "Review desktop menus",
			disposition: "accepted",
			attempt: { id: "attempt-one", state: "running", outcome: null },
			landed: false,
			check: null,
			waiting: null,
		};
		fake.feed([
			started,
			{ ...started, seq: 2, type: "work.card", card },
			{
				...started,
				seq: 3,
				type: "work.card",
				card: {
					...card,
					workItemId: "web-task",
					title: "Review web menus",
					disposition: "completed",
					attempt: null,
					landed: true,
					deployment: "deployed",
					check: "pass",
				},
			},
		]);
		queryClient.setQueryData(
			osQuery.osWorkspaces.workspaces.activity.queryKey({
				input: { workspaceId: "ws-1", kinds: ["output"], limit: 3 },
			}),
			{
				items: [
					{
						id: "change",
						workspaceId: "ws-1",
						seq: 1,
						kind: "output",
						entityId: "file-1",
						revision: 1,
						actor: { kind: "user", id: "person" },
						changeRecordId: "revision-1",
						title: "Menu notes",
						summary: null,
						occurredAt: at,
					},
				],
				coverage: "recorded_only",
				next: null,
			},
		);
		mount(fake, undefined, undefined, {
			listOpen: true,
			onSelectConversation: select,
			unreadByConversation: new Map([["c2", 2]]),
		});
		const brief = [...host.querySelectorAll("button")].find((button) =>
			button.textContent?.startsWith("Catch up"),
		)!;
		await act(async () => brief.click());
		// The panel loads on demand, which takes longer on a busy machine.
		const work = await vi.waitFor(() => {
			const panel = document.querySelector(
				'[aria-label="Tasks from this chat"]',
			);
			if (!panel) throw new Error("The panel is still loading");
			return panel;
		});
		const recent = document.querySelector('[aria-label="Recently updated"]')!;
		expect(work.querySelectorAll('[aria-label="Linked task"]')).toHaveLength(2);
		expect(
			work.querySelector('[aria-label="In progress"]')?.textContent,
		).toContain("Run status unknown");
		const checked = work.querySelector('[aria-label="Done and checked"]');
		expect(checked?.textContent).toContain("Review web menus");
		expect(checked?.textContent).toContain(
			"Change saved · Released · Not checked live",
		);
		expect(work.textContent).not.toContain("Run controls");
		expect(
			work.querySelector('a[href="/work/items/desktop-task"]'),
		).not.toBeNull();
		expect(recent.querySelector("button")?.textContent).toContain(
			"Review the brief",
		);
		expect(
			recent.querySelector('[aria-label="2 unread messages"]'),
		).not.toBeNull();
		expect(recent.querySelector("a")?.getAttribute("href")).toBe(
			"/outputs/file-1",
		);
		act(() =>
			fake.feed([
				{
					...started,
					seq: 4,
					type: "work.card",
					card: { ...card, disposition: "completed" },
				},
			]),
		);
		expect(work.querySelectorAll('[aria-label="Linked task"]')).toHaveLength(2);
		expect(
			work.querySelector('[aria-label="Other tasks"]')?.textContent,
		).toContain("Review desktop menus");
		await act(async () =>
			document
				.querySelector<HTMLButtonElement>(
					'[aria-label="Waiting for you"] button',
				)!
				.click(),
		);
		expect(select).toHaveBeenCalledWith("c2");
		expect(sendTurns(fake)).toEqual([]);
	});

	it("starts a structured research task in the selected linked project without starting a chat", async () => {
		const fake = fakeClient("c1");
		fake.feed([started]);
		const projectId = "5fe58aa7-e902-443b-963d-f36209251611";
		queryClient.setQueryData(
			workspaceWorkOfferProjectsQueryOptions("ws-1", true).queryKey,
			{
				hasLinkedProjects: true,
				items: [
					{ id: "5fe58aa7-e902-443b-963d-f36209251612", name: "Web" },
					{ id: projectId, name: "Desktop" },
				],
			},
		);
		sessionStorage.setItem(
			"tedix.workspace-chat.draft.ws-1.c1",
			"Review the desktop menu",
		);
		mount(fake);
		const prepare = () =>
			[...document.querySelectorAll<HTMLButtonElement>("button")].find(
				(button) => button.textContent === "Prepare a background task",
			);
		expect(prepare()).toBeUndefined();
		await act(async () =>
			host
				.querySelector<HTMLButtonElement>('[aria-label="Add to your message"]')!
				.click(),
		);
		await act(async () => prepare()!.click());
		await vi.waitFor(() =>
			expect(
				document.querySelector<HTMLButtonElement>(
					'[aria-label="Choose lead project"]',
				)?.disabled,
			).toBe(false),
		);
		const done = document.querySelector<HTMLTextAreaElement>(
			'[role="dialog"] textarea',
		)!;
		act(() => {
			Object.getOwnPropertyDescriptor(
				HTMLTextAreaElement.prototype,
				"value",
			)!.set!.call(done, "List three improvements");
			done.dispatchEvent(new Event("input", { bubbles: true }));
		});
		const start = Array.from(
			document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'),
		).find((button) => button.textContent === "Start background task")!;
		expect(start.disabled).toBe(true);
		await act(async () =>
			document
				.querySelector<HTMLButtonElement>('[aria-label="Choose lead project"]')!
				.click(),
		);
		await act(async () =>
			[...document.querySelectorAll<HTMLElement>('[role="option"]')]
				.find((option) => option.textContent === "Desktop")!
				.click(),
		);
		await act(async () => start.click());
		expect(sendTurns(fake)).toEqual([
			[
				"sendTurn",
				{
					text: "Review the desktop menu",
					backgroundTask: {
						title: "Review the desktop menu",
						brief: "Review the desktop menu",
						doneWhen: "List three improvements",
						executor: "any-local",
						changesCode: false,
						requiresRepository: false,
						projectId,
					},
				},
			],
		]);
	});

	it("blocks the composer when the plan has ended and shows member guidance outside the input", () => {
		queryClient.setQueryData<unknown>(
			runtimeEntitlementsQueryOptions().queryKey,
			{
				entitlement: {
					planKey: "growth",
					planName: "Growth",
					status: "cancelled",
					periodStart: "2026-11-01T00:00:00.000Z",
					periodEnd: "2026-12-01T00:00:00.000Z",
					active: false,
					settlementMode: "managed",
					source: "managed-plan",
					version: 1,
				},
				modelPolicy: null,
			},
		);
		const fake = fakeClient("c1");
		mount(fake);
		const input = host.querySelector("textarea")!;
		expect(input.placeholder).toBe("");
		const notice = host.querySelector(
			'[data-slot="chat-message-box"] [data-plan-ended]',
		);
		expect(notice?.textContent).toContain("Your plan has ended");
		expect(notice?.textContent).toContain(
			"Ask an owner to choose a plan in Billing.",
		);
		expect(notice?.querySelector("a")).toBeNull();
		expect(input.disabled).toBe(true);
		expect(sendTurns(fake)).toEqual([]);
	});

	it("attaches a file picked with @ and leaves its name out of the mentions", async () => {
		queryClient.setQueryData<unknown>(
			canvasOutputsQueryOptions("ws-1").queryKey,
			{
				items: [
					["old", "Notes for Mia.md", "2026-12-03T00:00:00.000Z"],
					["best", "Mia budget.pdf", "2026-12-01T00:00:00.000Z"],
				].map(([id, title, updatedAt]) => ({
					id,
					title,
					updatedAt,
					kind: "document",
					status: "active",
				})),
				truncated: false,
			},
		);
		sessionStorage.setItem("tedix.workspace-chat.draft.ws-1.c1", "Check @mia");
		const fake = fakeClient("c1");
		mount(fake);
		const input = host.querySelector("textarea")!;
		await act(async () => {
			input.focus();
			input.setSelectionRange(10, 10);
			input.dispatchEvent(new Event("select", { bubbles: true }));
		});
		expect(
			[...document.querySelectorAll('[role="option"]')].map(
				(option) => option.textContent,
			),
		).toEqual(["Mia budget.pdfFile", "Notes for Mia.mdFile"]);
		await act(async () => {
			input.dispatchEvent(
				new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
			);
		});
		await act(async () =>
			host.querySelector<HTMLButtonElement>('[aria-label="Send"]')!.click(),
		);
		expect(sendTurns(fake)).toEqual([
			[
				"sendTurn",
				expect.objectContaining({
					text: "Check Mia budget.pdf",
					attachments: [{ outputId: "best" }],
				}),
			],
		]);
	});

	it("keeps a page from the browser tab on this device until Send", async () => {
		const fake = fakeClient("c1");
		mount(fake);
		uploadWorkspaceChatFile.mockClear();
		// happy-dom has no layout.
		vi.spyOn(HTMLElement.prototype, "checkVisibility").mockReturnValue(true);
		// Tedix Desktop hands it over with this event.
		await act(async () => {
			document.dispatchEvent(
				new CustomEvent("tedix-browser-ask", {
					detail: JSON.stringify([
						{ name: "Page - Shop.md", type: "text/markdown", text: "# Shop" },
					]),
				}),
			);
		});
		expect(
			document.documentElement.getAttribute("data-tedix-browser-ask"),
		).toBe("added");
		document.documentElement.removeAttribute("data-tedix-browser-ask");
		expect(host.textContent).toContain("Page - Shop.md");
		expect(uploadWorkspaceChatFile).not.toHaveBeenCalled();
		expect(JSON.stringify({ ...localStorage })).not.toContain("Shop");
		expect(sendTurns(fake)).toEqual([]);
		const send = () =>
			act(async () =>
				host.querySelector<HTMLButtonElement>('[aria-label="Send"]')!.click(),
			);
		uploadWorkspaceChatFile.mockRejectedValueOnce(new Error("offline"));
		await send();
		expect(sendTurns(fake)).toEqual([]);
		expect(host.textContent).toContain("your message was not sent");
		await send();
		expect(sendTurns(fake)).toEqual([
			[
				"sendTurn",
				expect.objectContaining({
					attachments: [{ outputId: "photo", chatOnly: true }],
				}),
			],
		]);
	});

	it("sends 100 files from a folder and names the files that do not fit", async () => {
		const fake = fakeClient("c1");
		mount(fake);
		const files = Array.from(
			{ length: 102 },
			(_, index) =>
				new File(["receipt"], `receipt-${index + 1}.txt`, {
					type: "text/plain",
				}),
		);
		for (const file of files.slice(0, 100)) {
			uploadWorkspaceChatFile.mockResolvedValueOnce({
				resourceId: file.name,
				filename: file.name,
				mimeType: file.type,
			});
		}
		const folder = (...batches: unknown[][]) => ({
			isDirectory: true,
			createReader: () => ({
				readEntries: (read: (entries: unknown[]) => void) =>
					queueMicrotask(() => read(batches.shift() ?? [])),
			}),
		});
		const entries = files.map((file) => ({
			isFile: true,
			file: (read: (file: File) => void) => queueMicrotask(() => read(file)),
		}));
		const rootEntry = folder(entries.slice(0, 25), [folder(entries.slice(25))]);
		const disclosure = () =>
			[...host.querySelectorAll("button")].find(
				(button) => button.textContent?.trim() === "100 files",
			)!;
		await act(async () => {
			host.querySelector("textarea")!.dispatchEvent(
				Object.assign(new Event("drop", { bubbles: true, cancelable: true }), {
					dataTransfer: {
						types: ["Files"],
						files: [],
						items: [{ kind: "file", webkitGetAsEntry: () => rootEntry }],
					},
				}),
			);
		});
		expect(
			host.querySelector('[data-slot="attachment-error"]')?.textContent,
		).toContain("Not added: receipt-101.txt, receipt-102.txt.");
		expect(disclosure().getAttribute("aria-expanded")).toBe("false");
		await act(async () => disclosure().click());
		expect(
			host.querySelectorAll('[aria-label="Files added to this message"] li'),
		).toHaveLength(100);
		await act(async () =>
			host.querySelector<HTMLButtonElement>('[aria-label="Send"]')!.click(),
		);
		const attachments = files
			.slice(0, 100)
			.map(({ name }) => ({ outputId: name, chatOnly: true as const }));
		expect(sendTurns(fake)).toEqual([
			["sendTurn", expect.objectContaining({ attachments })],
		]);
		act(() =>
			fake.feed([
				{
					...started,
					attachments: attachments.map(({ outputId, chatOnly }) => ({
						outputId,
						chatOnly,
						title: outputId,
						revision: 1,
						revisionId: outputId,
					})),
				},
			]),
		);
		expect(disclosure().getAttribute("aria-expanded")).toBe("false");
	});

	it.each(["Send", "Enter"])(
		"previews a dropped image and sends it without a caption via %s",
		async (method) => {
			const fake = fakeClient("c1");
			mount(fake);
			const input = host.querySelector("textarea")!;
			const send = host.querySelector<HTMLButtonElement>(
				'[aria-label="Send"]',
			)!;
			expect(send.disabled).toBe(true);
			const file = new File(["image"], "photo.png", { type: "image/png" });
			await act(async () => {
				input.dispatchEvent(
					Object.assign(
						new Event("drop", { bubbles: true, cancelable: true }),
						{
							dataTransfer: { types: ["Files"], files: [file] },
						},
					),
				);
			});
			expect(send.disabled).toBe(false);
			const preview = host.querySelector<HTMLButtonElement>(
				'[aria-label="Open photo.png"]',
			)!;
			expect(preview.querySelector("img")).not.toBeNull();
			await act(async () => preview.click());
			expect(document.querySelector('[role="dialog"] img')).not.toBeNull();
			await act(async () =>
				document
					.querySelector<HTMLButtonElement>(
						'[role="dialog"] [aria-label="Close"]',
					)!
					.click(),
			);
			await act(async () => {
				if (method === "Send") send.click();
				else
					input.dispatchEvent(
						new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
					);
			});
			const attachments = [{ outputId: "photo", chatOnly: true as const }];
			expect(sendTurns(fake)).toEqual([
				[
					"sendTurn",
					expect.objectContaining({
						attachments,
						text: expect.stringMatching(/\S/),
					}),
				],
			]);
			const [[, { text }]] = sendTurns(fake) as [[string, { text: string }]];
			// Use the cached file metadata without renewing its URL over the network.
			onlineManager.setOnline(false);
			onTestFinished(() => onlineManager.setOnline(true));
			queryClient.setQueryData<unknown>(
				osQuery.osWorkspaces.resources.getFile.queryOptions({
					input: {
						workspaceId: "ws-1",
						resourceId: "photo",
						chat: { conversationId: "c1", seq: started.seq },
					},
				}).queryKey,
				{
					mimeType: file.type,
					url: "https://example.com/photo.png",
					filename: file.name,
					size: file.size,
				},
			);
			act(() =>
				fake.feed([
					{
						...started,
						text,
						attachments: [
							{
								...attachments[0]!,
								title: file.name,
								revision: 1,
								revisionId: "r1",
							},
						],
					},
				]),
			);
			expect(host.textContent).not.toContain(text);
			const sent = host.querySelector<HTMLButtonElement>(
				'[aria-label="Message files"] [aria-label="Open photo.png"]',
			)!;
			await act(async () => sent.click());
			expect(document.querySelector('[role="dialog"] img')).not.toBeNull();
		},
	);

	it.each([true, false])(
		"keeps the loaded attachment URL past expiry and renews on error (chatOnly: %s)",
		async (chatOnly) => {
			vi.useFakeTimers();
			onTestFinished(() => {
				vi.useRealTimers();
			});
			const resource = { workspaceId: "ws-1", resourceId: "photo" };
			const chat = { conversationId: "c1", seq: started.seq };
			const input = chatOnly ? { ...resource, chat } : resource;
			const { queryKey } = osQuery.osWorkspaces.resources.getFile.queryOptions({
				input,
			});
			const file = {
				mimeType: "image/png",
				filename: "photo.png",
				size: 1,
				url: "https://example.com/photo.png?sig=first",
				expiresAt: new Date(Date.now() + 300_000).toISOString(),
			};
			const renewed = {
				...file,
				url: "https://example.com/photo.png?sig=renewed",
			};
			const fetch = vi
				.spyOn(globalThis, "fetch")
				.mockImplementation(async () => Response.json({ json: renewed }));
			onTestFinished(() => fetch.mockRestore());
			queryClient.setQueryData(queryKey, file);
			if (!chatOnly) {
				queryClient.setQueryData<unknown>(
					osQuery.osWorkspaces.resources.get.queryOptions({ input: resource })
						.queryKey,
					{
						resource: {
							resourceType: "file",
							metadata: { mimeType: file.mimeType },
						},
					},
				);
			}
			await act(async () => {
				root.render(
					<QueryClientProvider client={queryClient}>
						<WorkspaceChatMessageFiles
							workspaceId={resource.workspaceId}
							chat={chat}
							canSave={false}
							files={[
								{
									outputId: resource.resourceId,
									title: file.filename,
									revision: 1,
									revisionId: "r1",
									...(chatOnly ? { chatOnly: true } : {}),
								},
							]}
						/>
					</QueryClientProvider>,
				);
			});
			const image = host.querySelector<HTMLImageElement>("img")!;
			const { src, srcset } = image;
			act(() => image.dispatchEvent(new Event("load")));
			await act(async () => vi.advanceTimersByTimeAsync(301_000));
			expect(fetch).not.toHaveBeenCalled();
			expect(image.src).toBe(src);
			expect(image.srcset).toBe(srcset);

			// A gallery or another file reader can refresh the same query.
			await act(async () => {
				queryClient.setQueryData(queryKey, renewed);
				await vi.advanceTimersByTimeAsync(1);
			});
			expect(image.src).toBe(src);
			expect(image.srcset).toBe(srcset);
			act(() => image.dispatchEvent(new Event("error")));
			expect(image.src).toContain("sig=renewed");
			expect(fetch).not.toHaveBeenCalled();

			// If the loaded URL is still the newest one, an error asks for a new one.
			fetch.mockResolvedValueOnce(
				Response.json({
					json: { ...file, url: "https://example.com/photo.png?sig=recovered" },
				}),
			);
			act(() => image.dispatchEvent(new Event("load")));
			await act(async () => {
				image.dispatchEvent(new Event("error"));
				await vi.advanceTimersByTimeAsync(1);
			});
			expect(image.src).toContain("sig=recovered");
			act(() => image.dispatchEvent(new Event("error")));
			expect(fetch).toHaveBeenCalledTimes(1);
		},
	);

	it("adds catalog facts only to offered models and sends the workspace id", async () => {
		const fake = fakeClient("c1");
		const gateway = "gateway/team/chat";
		const workers = "@cf/sample/model";
		fake.set({
			state: {
				...fake.getSnapshot().state,
				models: [
					{ id: gateway, label: "Team" },
					{ id: workers, label: "Sample" },
				],
			},
		});
		queryClient.setQueryData<unknown>(modelCatalogQueryOptions().queryKey, {
			models: [
				{ ref: "openai/extra", modelId: "extra", label: "Not offered" },
				{
					ref: gateway,
					modelId: "team/chat",
					contextTokens: 128000,
					gatewayPrice: { inputUsdPerMillion: 0, outputUsdPerMillion: 2 },
				},
				{
					ref: `workers-ai/${workers}`,
					modelId: workers,
					contextTokens: 64000,
					creditPrice: { inputPerMillion: 172, outputPerMillion: 1720 },
				},
			],
		});
		queryClient.setQueryData<unknown>(
			osQuery.modelCatalog.listProviderModels.queryOptions({ input: {} })
				.queryKey,
			{ models: [] },
		);
		sessionStorage.setItem("tedix.workspace-chat.draft.ws-1.c1", "Hello");
		mount(fake);
		await act(async () =>
			host
				.querySelector<HTMLButtonElement>(
					'[aria-label="Team · Chat settings"]',
				)!
				.click(),
		);
		await act(async () =>
			document
				.querySelector<HTMLButtonElement>('[aria-label="Model: Team"]')!
				.click(),
		);
		const rows = document.querySelectorAll<HTMLElement>(
			'[role="menuitemradio"]',
		);
		expect(rows).toHaveLength(2);
		expect(rows[0]?.textContent).toContain(
			"Runs on your own AI · Provider’s price: $0 in / $2 out per 1M tokens",
		);
		expect(rows[1]?.textContent).toContain(
			"Medium cost · 172 in / 1,720 out credits per 1M tokens",
		);
		await act(async () => rows[1]!.click());
		await act(async () =>
			host.querySelector<HTMLButtonElement>('[aria-label="Send"]')!.click(),
		);
		expect(sendTurns(fake)).toEqual([
			["sendTurn", expect.objectContaining({ modelId: workers })],
		]);
	});

	it("opens effort by keyboard, remembers a pick and sends it with the model", async () => {
		const fake = fakeClient("c1");
		const modelId = "azure-openai/terra";
		fake.set({
			state: {
				...fake.getSnapshot().state,
				models: [
					{ id: modelId, label: "Terra", reasoningEfforts: ["low", "high"] },
				],
			},
		});
		const preferenceKey = userPreferencesQueryOptions().queryKey;
		queryClient.setQueryData<unknown>(preferenceKey, {
			preferences: DEFAULT_OS_USER_PREFERENCES,
		});
		sessionStorage.setItem(
			"tedix.workspace-chat.draft.ws-1.c1",
			"Think about this",
		);
		mount(fake);
		const settings = host.querySelector<HTMLButtonElement>(
			'[aria-label="Terra · Chat settings"]',
		)!;
		vi.spyOn(settings, "getClientRects").mockReturnValue([
			new DOMRect(),
		] as unknown as DOMRectList);
		await act(async () => {
			window.dispatchEvent(
				new KeyboardEvent("keydown", {
					key: "E",
					ctrlKey: true,
					shiftKey: true,
					cancelable: true,
				}),
			);
		});
		await vi.waitFor(() =>
			expect(document.querySelector('[role="listbox"]')).not.toBeNull(),
		);
		expect(document.body.textContent).toContain(
			"Higher effort uses more credits.",
		);
		const high = [
			...document.querySelectorAll<HTMLElement>('[role="option"]'),
		].find((option) => option.textContent === "High")!;
		await act(async () => high.click());
		expect(queryClient.getQueryData(preferenceKey)).toMatchObject({
			preferences: { conversationReasoningEffort: "high" },
		});
		await act(async () =>
			host.querySelector<HTMLButtonElement>('[aria-label="Send"]')!.click(),
		);
		expect(sendTurns(fake)).toEqual([
			[
				"sendTurn",
				expect.objectContaining({ modelId, reasoningEffort: "high" }),
			],
		]);
	});

	describe("the model picked in a person's chat", () => {
		const vertex = "gateway/vertex/google/gemini-flash-lite";
		const models = [
			{ id: "azure-openai/terra", label: "Terra" },
			{ id: vertex, label: "Gemini Flash Lite" },
		];
		beforeEach(() => {
			queryClient.setQueryData<unknown>(modelCatalogQueryOptions().queryKey, {
				models: [],
				personChatModelRef: "azure-openai/terra",
			});
			queryClient.setQueryData<unknown>(
				osQuery.modelCatalog.listProviderModels.queryOptions({ input: {} })
					.queryKey,
				{ models: [] },
			);
		});
		const click = (root: ParentNode, selector: string) =>
			act(async () => root.querySelector<HTMLElement>(selector)!.click());
		const expectVertex = async (fake: ReturnType<typeof fakeClient>) => {
			await click(host, '[aria-label="Send"]');
			expect(sendTurns(fake).at(-1)).toEqual([
				"sendTurn",
				expect.objectContaining({ modelId: vertex }),
			]);
			await click(host, '[aria-label="Gemini Flash Lite · Chat settings"]');
			expect(
				document.querySelector('[aria-label="Model: Gemini Flash Lite"]'),
			).not.toBeNull();
		};

		it("stays after the new chat gets its id and a reply under the provider's name", async () => {
			const fake = fakeClient(null);
			fake.set({ state: { ...fake.getSnapshot().state, models } });
			const props = { modelDefault: "personChat" as const };
			mount(fake, undefined, undefined, { ...props, conversationId: null });
			await click(host, '[aria-label="Terra · Chat settings"]');
			await click(document, '[aria-label="Model: Terra"]');
			await act(async () =>
				document
					.querySelectorAll<HTMLElement>('[role="menuitemradio"]')[0]!
					.click(),
			);
			sessionStorage.setItem("tedix.workspace-chat.draft.ws-1.c1", "Again");
			act(() =>
				fake.set({
					state: { ...fake.getSnapshot().state, conversationId: "c1" },
				}),
			);
			mount(fake, undefined, undefined, { ...props, conversationId: "c1" });
			act(() =>
				fake.feed([
					{ ...started, requestedModelId: vertex },
					{
						type: "assistant.done",
						seq: 2,
						at,
						conversationId: "c1",
						turnId: "t1",
						messageId: "t1",
						text: "Two.",
						model: "google/gemini-flash-lite",
					},
				]),
			);
			await expectVertex(fake);
		});

		it("sends nothing to a Tedix model once the chat's own model is gone, until one is picked", async () => {
			const fake = fakeClient("c1");
			fake.set({
				state: { ...fake.getSnapshot().state, models: models.slice(0, 1) },
			});
			fake.feed([{ ...started, requestedModelId: vertex }]);
			act(() =>
				fake.feed([
					{
						seq: 2,
						at,
						conversationId: "c1",
						type: "turn.finished",
						turnId: "t1",
						status: "done",
						durationMs: 1,
					},
				]),
			);
			sessionStorage.setItem("tedix.workspace-chat.draft.ws-1.c1", "Again");
			mount(fake);
			const gone = host.querySelector("[data-own-model-gone]")!;
			expect(gone.textContent).toContain("google/gemini-flash-lite");
			await click(host, '[aria-label="Send"]');
			expect(sendTurns(fake)).toEqual([]);
			await click(gone, '[aria-label="Model: Choose a model"]');
			await click(document, '[role="menuitemradio"]');
			expect(host.querySelector("[data-own-model-gone]")).toBeNull();
			await click(host, '[aria-label="Send"]');
			expect(sendTurns(fake).at(-1)).toEqual([
				"sendTurn",
				expect.objectContaining({ modelId: "azure-openai/terra" }),
			]);
		});

		it.each([
			["its message", { requestedModelId: vertex }, null],
			["the opening frame, when that message is not loaded", {}, vertex],
		])(
			"is read again from %s when the chat is reopened",
			async (_from, asked, modelId) => {
				const fake = fakeClient("c1");
				fake.set({
					state: {
						...fake.getSnapshot().state,
						models,
						conversationModel: modelId ? { modelId } : null,
					},
				});
				fake.feed([
					{ ...started, ...asked },
					{
						type: "assistant.done",
						seq: 2,
						at,
						conversationId: "c1",
						turnId: "t1",
						messageId: "t1",
						text: "Two.",
						model: "google/gemini-flash-lite",
					},
				]);
				sessionStorage.setItem("tedix.workspace-chat.draft.ws-1.c1", "Again");
				mount(fake, undefined, undefined, { modelDefault: "personChat" });
				await expectVertex(fake);
			},
		);
	});

	it("moves between your own messages, revealing undrawn turns and paging past other people's messages", () => {
		const fake = fakeClient("c1");
		fake.feed(
			Array.from({ length: 32 }, (_, index) => ({
				...started,
				seq: 3 + index,
				turnId: `message-${index}`,
				authorId: index === 1 ? "someone-else" : "p",
				text: `Prompt ${index}`,
			})),
		);
		fake.set({
			state: { ...fake.getSnapshot().state, viewerId: "p", hasEarlier: true },
		});
		mount(fake);
		const mark = (id: string) =>
			host.querySelector<HTMLButtonElement>(`[data-message-mark="${id}"]`)!;
		const row = (id: string) =>
			host.querySelector(`[data-chat-turn-id="${id}"]`);
		const earlierRequests = () =>
			fake.calls.filter(
				(call) => Array.isArray(call) && call[0] === "loadEarlier",
			);
		const press = (button: HTMLElement, key: string) =>
			act(() =>
				button.dispatchEvent(
					new KeyboardEvent("keydown", { key, bubbles: true }),
				),
			);

		expect(row("message-0")).toBeNull();
		expect(mark("message-1")).toBeNull();
		act(() => mark("message-0").click());
		expect(row("message-0")).not.toBeNull();
		press(mark("message-0"), "ArrowDown");
		expect(document.activeElement).toBe(mark("message-2"));
		press(mark("message-2"), "ArrowUp");
		press(mark("message-0"), "ArrowUp");
		expect(earlierRequests()).toHaveLength(1);
		act(() =>
			fake.feed([
				{
					...started,
					at: "2026-11-06T12:00:00.000Z",
					seq: 2,
					authorId: "someone-else",
					turnId: "other",
				},
			]),
		);
		expect(earlierRequests()).toHaveLength(2);
		act(() => fake.feed([{ ...started, at: "2026-11-05T12:00:00.000Z" }]));
		expect(row("t1")).not.toBeNull();
		expect(document.activeElement).toBe(mark("t1"));
	});

	it("opens a Quick search result that takes another page and is outside the drawn turns", () => {
		const fake = fakeClient("c1");
		fake.feed(
			Array.from({ length: 32 }, (_, index) => ({
				...started,
				seq: 3 + index,
				turnId: `later-${index}`,
			})),
		);
		fake.set({
			state: { ...fake.getSnapshot().state, hasEarlier: true },
		});
		mount(fake, undefined, undefined, { searchMessageId: "t1" });
		expect(fake.calls).toContainEqual(["loadEarlier"]);
		act(() => fake.feed([{ ...started, at: "2026-11-05T12:00:00.000Z" }]));
		expect(
			host
				.querySelector("[data-chat-search-match]")
				?.getAttribute("data-chat-turn-id"),
		).toBe("t1");
		expect(host.querySelector('[data-chat-turn-id="later-0"]')).not.toBeNull();
	});

	it("loads and jumps to an older unread reply, leaving its prompt above the divider", () => {
		const fake = fakeClient("c1");
		fake.feed(
			Array.from({ length: 32 }, (_, index) => ({
				...started,
				seq: 3 + index,
				turnId: `later-${index}`,
			})),
		);
		fake.set({
			state: { ...fake.getSnapshot().state, hasEarlier: true },
		});
		mount(fake, { turnId: "t1", part: "reply" });
		const jump = Array.from(host.querySelectorAll("button")).find(
			(button) => button.textContent === "Jump to first unread",
		);
		expect(jump).toBeDefined();
		act(() => jump?.click());
		expect(fake.calls).toContainEqual(["loadEarlier"]);
		act(() =>
			fake.feed([
				started,
				{
					...started,
					seq: 2,
					type: "assistant.delta",
					messageId: "reply-1",
					text: "Unread reply",
				},
			]),
		);
		const divider = host.querySelector(".workspace-chat-unread-divider");
		expect(divider?.textContent).toBe("New messages");
		expect(
			divider
				?.closest("[data-chat-turn-id]")
				?.getAttribute("data-chat-turn-id"),
		).toBe("t1");
		expect(divider?.parentElement?.textContent).toContain("Unread reply");
		expect(divider?.parentElement?.textContent).not.toContain(started.text);
		expect(document.activeElement).toBe(divider);
	});

	it("says under the reply which own key failed when Tedix credits took over", () => {
		const fake = fakeClient("c1");
		mount(fake);
		const base = { at, conversationId: "c1", turnId: "t1" };
		act(() =>
			fake.feed([
				started,
				{
					...base,
					seq: 2,
					type: "turn.own_key_fallback",
					fallback: {
						kind: "key",
						name: "Azure OpenAI",
						reason: "spend_limit_reached",
					},
				},
				{
					...base,
					seq: 3,
					type: "assistant.done",
					messageId: "reply-1",
					text: "The answer",
				},
			]),
		);
		const reply = host.querySelector(".workspace-chat-reply");
		expect(reply?.textContent).toContain(
			"Your organization's own key (Azure OpenAI) reached its monthly spend limit, so this reply moved to Tedix credits.",
		);
		expect(
			reply?.querySelector('a[href="/account/settings/models"]')?.textContent,
		).toBe("Open Providers");
	});

	it("says what a working reply does from the start and names the files it reads", () => {
		const fake = fakeClient("c1");
		mount(fake);
		const base = { at, conversationId: "c1", turnId: "t1" };
		const working = () =>
			host.querySelector('[data-testid="workspace-chat-working"]')?.textContent;
		const activity = () =>
			host.querySelector(".workspace-chat-activity-summary")?.textContent;
		const read = (seq: number, stepId: string, file: string) => ({
			...base,
			seq,
			type: "step.started" as const,
			stepId,
			label: `Reading ${file}`,
			kind: "read" as const,
			tool: "outputs.readFileText",
			file,
		});
		const done = (seq: number, stepId: string) => ({
			...base,
			seq,
			type: "step.finished" as const,
			stepId,
			status: "ok" as const,
			durationMs: 20,
		});
		act(() => fake.feed([started]));
		expect(working()).toContain("Reading the message and saved notes");
		act(() => fake.feed([{ ...base, seq: 2, type: "turn.model", model: "m" }]));
		expect(working()).toContain("Thinking about the request");
		act(() =>
			fake.feed([
				{
					...base,
					seq: 3,
					type: "step.started",
					stepId: "code",
					label: "Running a script",
					kind: "code",
					tool: "run_code",
					input: { code: "async (env) => env.outputs.list()" },
				},
			]),
		);
		expect(activity()).toBe("Opening the workspace's files");
		act(() =>
			fake.feed([read(4, "a", "budget.csv"), read(5, "b", "notes.md")]),
		);
		expect(activity()).toBe("Reading budget.csv and notes.md");
		act(() => fake.feed([done(6, "a")]));
		expect(activity()).toBe("Reading notes.md");
		// The script still runs, but nothing is being read any more.
		act(() => fake.feed([done(7, "b")]));
		expect(activity()).toBe("Read budget.csv and notes.md");
		// A file read to change it is named once.
		act(() =>
			fake.feed([
				{
					...read(8, "c", "notes.md"),
					kind: "write",
					label: "Editing notes.md",
				},
				done(9, "c"),
			]),
		);
		expect(activity()).toBe("Read budget.csv, changed notes.md");
	});

	it("shows the answer from a saved command receipt without turning machine text into links", () => {
		const fake = fakeClient("c1");
		mount(fake);
		const receipt = JSON.stringify({
			threadId: "thread",
			runId: "run",
			status: "completed",
			reply:
				"Saved two files.\n\n- [first.pdf](</tmp/a folder/first.pdf>)\n- [second.pdf](</tmp/second.pdf>)\n[untrusted](/work)",
			error: null,
		});
		const notice = (seq: number, output: string) => ({
			seq,
			at,
			conversationId: "c1",
			type: "agent_run.ended" as const,
			turnId: "agent-run-ended:" + seq,
			text: "The background command on studio ended.\n\n" + output,
		});
		act(() =>
			fake.feed([
				notice(1, "Exit code 0\n" + receipt),
				notice(2, "Exit code 1\nPermission denied"),
			]),
		);
		const answers = [...host.querySelectorAll(".workspace-chat-prose > p")];
		expect(answers.map((node) => node.textContent)).toEqual([
			"Saved two files.\n\n- first.pdf\n- second.pdf\n[untrusted](/work)",
			"Exit code 1\nPermission denied",
		]);
		expect(answers[0]!.querySelector("a")).toBeNull();
		expect(host.textContent).not.toContain("threadId");
		expect(host.textContent).not.toContain("/tmp/");
		expect(host.textContent).toContain(
			"The background command on studio ended.",
		);
	});

	it("shows a tedi's part with a working Stop, then its answer as that tedi's reply", () => {
		const fake = fakeClient("c1");
		mount(fake);
		const update = (seq: number, status: "working" | "done") => ({
			seq,
			at,
			conversationId: "c1",
			type: "chat_part.updated" as const,
			turnId: "t1",
			part: {
				workspaceId: "w1",
				conversationId: "c2",
				turnId: "part-1",
				tediId: "writer",
				name: "Writer",
				request: "Draft an intro",
			},
			status,
			...(status === "working" ? { step: "Reading Trip budget" } : {}),
		});
		act(() => fake.feed([update(1, "working")]));
		const card = () => host.querySelector('[data-slot="chat-part-card"]')!;
		expect(card().textContent).toContain("Working · Reading Trip budget");
		const stop = [...card().querySelectorAll("button")].find(
			(button) => button.textContent === "Stop",
		)!;
		act(() => stop.click());
		expect(fake.calls).toContainEqual(["cancelTurn", "part-1"]);
		act(() =>
			fake.feed([
				update(2, "done"),
				{
					seq: 3,
					at,
					conversationId: "c1",
					type: "agent_run.ended",
					turnId: "chat-part-ended:part-1",
					tediId: "writer",
					text: "**Welcome** aboard.",
				},
			]),
		);
		expect(card().querySelector("button")).toBeNull();
		expect(
			host.querySelector(".workspace-chat-prose strong")?.textContent,
		).toBe("Welcome");
	});

	it("links a Work notice to its item and leaves other reminders as written", () => {
		const fake = fakeClient("c1");
		mount(fake);
		const reminder = (seq: number, text: string, workItemId?: string) => ({
			seq,
			at,
			conversationId: "c1",
			type: "reminder.posted" as const,
			turnId: `reminder-${seq}`,
			text,
			workItemId,
		});
		act(() =>
			fake.feed([
				reminder(1, "The requested comment arrived.", "w1"),
				// Saved before the link was structured.
				reminder(
					2,
					"The requested comment arrived. [Open Work Item](/work/items/w2).",
					"w2",
				),
				reminder(3, "Read [the plan](/work/items/w3)."),
			]),
		);
		const notices = [...host.querySelectorAll(".workspace-chat-prose > p")].map(
			(notice) => [
				notice.textContent,
				notice.querySelector("a")?.getAttribute("href"),
			],
		);
		expect(notices).toEqual([
			["The requested comment arrived. Open task", "/work/items/w1"],
			["The requested comment arrived. Open task", "/work/items/w2"],
			["Read [the plan](/work/items/w3).", undefined],
		]);
	});

	it("keeps release facts of a finished Work notice closed until opened", () => {
		const fake = fakeClient("c1");
		mount(fake);
		const sha = "b".repeat(40);
		act(() =>
			fake.feed([
				{
					seq: 1,
					at,
					conversationId: "c1",
					type: "reminder.posted",
					turnId: "reminder-1",
					text: "“Paging” is live in Tedix OS, and you can use it now.",
					workItemId: "w1",
					links: [
						{ label: "View evidence", href: "/work/items/check1" },
						{ label: "Elsewhere", href: "//example.test/x" },
					],
					details: [`Release on os: ${sha}`],
				},
			]),
		);
		const prose = host.querySelector(".workspace-chat-prose")!;
		expect(
			[...prose.querySelectorAll("a")].map((link) => [
				link.textContent,
				link.getAttribute("href"),
			]),
		).toEqual([
			["View evidence", "/work/items/check1"],
			["Open task", "/work/items/w1"],
		]);
		expect(prose.textContent).not.toContain(sha);
		const details = [...prose.querySelectorAll("button")].find(
			(button) => button.textContent === "Details",
		)!;
		act(() => details.click());
		expect(prose.textContent).toContain(sha);
	});

	it("shows a saved verification reply like a new one and leaves the same words from people alone", () => {
		const fake = fakeClient("c1");
		mount(fake);
		const sha = "b".repeat(40);
		const saved = `Verified on os at ${sha}. Evidence: /work/items/check1. Task: /work/items/w1`;
		const reminder = (seq: number, text: string, workItemId?: string) => ({
			seq,
			at,
			conversationId: "c1",
			type: "reminder.posted" as const,
			turnId: `reminder-${seq}`,
			text,
			workItemId,
		});
		act(() =>
			fake.feed([
				{ ...started, text: saved },
				reminder(2, saved),
				// Evidence for another task is never shown as this one's.
				reminder(3, saved, "w2"),
				reminder(4, saved, "w1"),
			]),
		);
		const turn = (id: string) =>
			host.querySelector(`[data-chat-turn-id="${id}"]`)!;
		expect(turn("t1").textContent).toContain(saved);
		expect(turn("reminder-2").textContent).toContain(saved);
		expect(turn("reminder-3").textContent).toContain(saved);

		const prose = turn("reminder-4").querySelector(".workspace-chat-prose")!;
		expect(prose.querySelector("p")!.textContent).toBe(
			"This change is live in Tedix OS, and you can use it now. An independent Check tried it there and it passed. View evidence · Open task",
		);
		expect(
			[...prose.querySelectorAll("a")].map((link) => link.getAttribute("href")),
		).toEqual(["/work/items/check1", "/work/items/w1"]);
		expect(prose.textContent).not.toContain(sha);
		const details = [...prose.querySelectorAll("button")].find(
			(button) => button.textContent === "Details",
		)!;
		act(() => details.click());
		expect(prose.textContent).toContain(`Release on os: ${sha}`);
	});

	it("shows no bare path or commit in the other saved verification replies", () => {
		const sha = "b".repeat(40);
		const task = "/work/items/w1";
		const step = "/work/items/check1";
		const replies = [
			`Stopped the ship and verify request. ${task}`,
			`Closed without an independent live result. Review the closeout at ${task}`,
			`A reviewer must approve the delivery at ${task}`,
			`Ship has not confirmed ${sha} on os. Check the serving revision and Ship receipt at ${step}`,
			`A runner needs browser to continue. Review the missing capability at ${step}`,
			`The repair limit was reached. The owner must review the remaining findings and decide whether to resume ${step}`,
			`The independent Check is on hold. Review its last attempt and requeue it when the missing evidence or access is available: ${step}`,
			`Dispatch is on hold. Review the runner or repair decision at ${task}`,
			`Live verification on os is still open. Inspect the current run and its prerequisites at ${step}`,
		];
		const fake = fakeClient("c1");
		mount(fake);
		act(() =>
			fake.feed(
				replies.map((text, index) => ({
					seq: index + 1,
					at,
					conversationId: "c1",
					type: "reminder.posted" as const,
					turnId: `reminder-${index}`,
					text,
					workItemId: "w1",
				})),
			),
		);
		const shown = [...host.querySelectorAll(".workspace-chat-prose")];
		expect(shown).toHaveLength(replies.length);
		shown.forEach((prose, index) => {
			expect(prose.textContent).not.toMatch(/\/work\/|b{40}/);
			expect(
				[...prose.querySelectorAll("a")].map((link) =>
					link.getAttribute("href"),
				),
			).toEqual(replies[index]!.endsWith(step) ? [step, task] : [task]);
		});
	});

	it("shows the current result in place of an outdated request and keeps the request as history", () => {
		const fake = fakeClient("c1");
		mount(fake);
		const asks = "“Paging” is waiting for an answer from you.";
		const notice = (seq: number, id: string, workItemId = "w1") => ({
			seq,
			at: `2026-12-25T10:0${seq}:00.000Z`,
			conversationId: "c1",
			type: "reminder.posted" as const,
			turnId: id,
			text: asks,
			links: [{ label: "Open question", href: "/work/interactions/q1" }],
			workItemId,
		});
		const card = (seq: number, now?: ConversationWorkCard["notice"]) => ({
			...started,
			seq,
			type: "work.card" as const,
			card: {
				workItemId: "w1",
				title: "Paging",
				disposition: now ? "completed" : "accepted",
				attempt: null,
				landed: false,
				check: now ? "pass" : "pending",
				waiting: now ? null : { prompt: null },
				notice: now,
			},
		});
		const shown = (id: string) => {
			const prose = host.querySelector(
				`[data-chat-turn-id="${id}"] .workspace-chat-prose`,
			)!;
			return {
				lead: prose.querySelector("p")?.textContent,
				links: [...prose.querySelectorAll("a")].map((link) =>
					link.getAttribute("href"),
				),
				text: prose.textContent!,
			};
		};
		// A later task update can be on the newest page without its original turn.
		act(() =>
			fake.feed([
				card(2),
				{
					...started,
					seq: 20,
					turnId: "older",
					type: "step.finished",
					stepId: "write",
					status: "ok",
					durationMs: 20,
				},
			]),
		);
		expect(host.textContent).toContain("Paging");
		expect(
			host.querySelector('[data-testid="workspace-chat-working"]'),
		).toBeNull();
		expect(host.querySelector('[aria-label="Stop"]')).toBeNull();
		act(() =>
			fake.feed([
				started,
				notice(3, "work-follow:f1"),
				// A comment reminder and another task's question are not this notice.
				notice(4, "work-comment:m1"),
				notice(5, "work-follow:f2", "w2"),
			]),
		);
		expect(
			host.querySelector('[data-testid="workspace-chat-working"]'),
		).not.toBeNull();
		const open = shown("work-follow:f1");
		expect(open.links).toEqual(["/work/interactions/q1", "/work/items/w1"]);
		expect(open.text).not.toContain("Earlier update");
		const others = () => [shown("work-comment:m1"), shown("work-follow:f2")];
		const before = others();

		act(() =>
			fake.feed([
				card(6, {
					turnId: "work-follow:f1",
					text: "“Paging” is live in Tedix OS.",
					links: [{ label: "View evidence", href: "/work/items/check1" }],
				}),
			]),
		);
		const done = shown("work-follow:f1");
		expect(done.lead).toBe(
			"“Paging” is live in Tedix OS. View evidence · Open task",
		);
		expect(done.links).toEqual(["/work/items/check1", "/work/items/w1"]);
		expect(done.text).toMatch(/Earlier update · .+ · “Paging” is waiting/);
		expect(others()).toEqual(before);

		// A newer notice carries the news, so the older one is only history.
		act(() => fake.feed([notice(7, "work-follow:f3"), card(8)]));
		expect(shown("work-follow:f1")).toMatchObject({
			links: [],
			text: expect.stringMatching(/^Earlier update · .+ · “Paging” is waiting/),
		});
		expect(shown("work-follow:f3").links).toContain("/work/interactions/q1");
	});

	it("never shows a recorded turn error the workspace did not sort", () => {
		const fake = fakeClient("c1");
		mount(fake);
		act(() =>
			fake.feed([
				started,
				{
					seq: 2,
					at,
					conversationId: "c1",
					type: "turn.finished",
					turnId: "t1",
					status: "error",
					error:
						"Connection error.: D1 DB is overloaded. Too many resources consumed within a 10 second window.",
					durationMs: 1000,
				},
			]),
		);
		expect(host.textContent).not.toContain("D1");
		expect(host.textContent).toContain(
			"Something went wrong, so this reply stopped. Try again.",
		);
	});

	it.each([
		["tedis", "tedi"],
		["members", "member"],
	] as const)(
		"opens the matching %s cap only for billing managers",
		(group, subject) => {
			queryClient.setQueryData<unknown>(
				operationalContextQueryOptions().queryKey,
				{
					authority: { role: "admin", permissions: ["billing:manage"] },
				},
			);
			const fake = fakeClient("c1");
			mount(fake);
			act(() =>
				fake.feed([
					started,
					{
						seq: 2,
						at,
						conversationId: "c1",
						type: "turn.finished",
						turnId: "t1",
						status: "error",
						error: `Old instructions (${subject}_monthly_credit_cap_reached) 123456 credits`,
						errorKind: "other",
						durationMs: 1000,
					},
				]),
			);
			const stopped = host.querySelector(
				'[data-testid="workspace-chat-turn-stopped"]',
			)!;
			expect(stopped.querySelector("a")?.getAttribute("href")).toBe(
				`/admin/billing?tab=limits#monthly-credit-caps-${group}`,
			);
		},
	);
	it("hides saved amounts and billing actions from someone without permission", () => {
		const fake = fakeClient("c1");
		mount(fake);
		act(() =>
			fake.feed([
				started,
				{
					seq: 2,
					at,
					conversationId: "c1",
					type: "turn.finished",
					turnId: "t1",
					status: "error",
					error:
						"Used 123456 credits (member_monthly_credit_cap_reached) 987654 credits",
					errorKind: "other",
					durationMs: 1000,
				},
			]),
		);
		const stopped = host.querySelector(
			'[data-testid="workspace-chat-turn-stopped"]',
		)!;
		expect(stopped.textContent).toContain("Ask an organization owner");
		expect(stopped.textContent).not.toMatch(/123456|987654/);
		expect(stopped.querySelector("a")).toBeNull();
	});
	it("tells a member who can help when credits run out, without figures or billing links", () => {
		const fake = fakeClient("c1");
		mount(fake);
		act(() =>
			fake.feed([
				started,
				{
					seq: 2,
					at,
					conversationId: "c1",
					type: "turn.finished",
					turnId: "t1",
					status: "error",
					error: `${runtimeInferenceDenialMessage("monthly_credit_limit_reached")} Only 2 credits are left, and this needs at least 6. An organization owner can buy a credit pack in Billing. Credits and caps renew on January 8, 2027 (UTC).`,
					errorKind: "other",
					durationMs: 1000,
				},
			]),
		);
		const stopped = host.querySelector(
			'[data-testid="workspace-chat-turn-stopped"]',
		)!;
		expect(stopped.textContent).toContain(
			"Ask an organization owner to add credits; credits and caps renew on January 8.",
		);
		expect(stopped.textContent).not.toMatch(
			/monthly_credit_limit_reached|Only 2|at least 6|buy a credit pack/,
		);
		expect(
			[...stopped.querySelectorAll("a")].map((a) => a.getAttribute("href")),
		).toEqual([
			"/account/settings/models#own-ai",
			"/team?tab=members&role=owner",
		]);
	});
	it.each([false, true])(
		"shows ways to fund a blocked trial reply (new chat would fit: %s)",
		(newChatWouldFit) => {
			queryClient.setQueryData<unknown>(
				operationalContextQueryOptions().queryKey,
				{ authority: { role: "admin", permissions: ["billing:manage"] } },
			);
			const fake = fakeClient("c1");
			mount(fake);
			act(() =>
				fake.feed([
					started,
					{
						seq: 2,
						at,
						conversationId: "c1",
						type: "turn.finished",
						turnId: "t1",
						status: "error",
						error: `${runtimeInferenceDenialMessage("monthly_credit_limit_reached")} ${newChatWouldFit ? "This conversation is long, and a longer conversation needs more credits for each reply. Start a new chat to continue with the credits left. " : ""}${creditLimitMessage("monthly_credit_limit_reached", { status: "trial", periodEnd: "2027-01-10T00:00:00Z", leftCredits: 6 }, 10)}`,
						errorKind: "other",
						durationMs: 1000,
					},
				]),
			);
			const stopped = host.querySelector(
				'[data-testid="workspace-chat-turn-stopped"]',
			)!;
			expect(
				stopped.querySelector(".workspace-chat-stopped-line > span")
					?.textContent,
			).toBe(
				`This reply needs at least 10 Tedix credits and 6 are left. ${
					newChatWouldFit
						? "This conversation is long; start a new chat to continue with the credits left."
						: "Trial credits do not renew; the trial ends on January 10."
				}`,
			);
			expect(
				[...stopped.querySelectorAll("a")].map((a) => a.getAttribute("href")),
			).toEqual([
				"/admin/billing?tab=credit-packs",
				"/admin/billing?tab=plan",
				"/account/settings/models#own-ai",
			]);
		},
	);

	it.each([
		[
			{ role: "owner", permissions: ["billing:manage"] },
			"Choose a plan",
			"/admin/billing?tab=plan",
		],
		[
			{ role: "member", permissions: [] },
			"Ask an organization owner to choose a plan.",
			"/team?tab=members&role=owner",
		],
	])(
		"says a trial has ended and gives the way on (%o)",
		(authority, text, href) => {
			queryClient.setQueryData<unknown>(
				operationalContextQueryOptions().queryKey,
				{
					authority,
				},
			);
			const fake = fakeClient("c1");
			mount(fake);
			act(() =>
				fake.feed([
					started,
					{
						seq: 2,
						at,
						conversationId: "c1",
						type: "turn.finished",
						turnId: "t1",
						status: "error",
						// Replies refused before the wording changed keep the old text.
						error:
							"The runtime entitlement period is inactive. (entitlement_period_inactive)",
						errorKind: "other",
						durationMs: 1000,
					},
				]),
			);
			const stopped = host.querySelector(
				'[data-testid="workspace-chat-turn-stopped"]',
			)!;
			expect(stopped.textContent).toContain(
				"trial or billing period has ended",
			);
			expect(stopped.textContent).toContain(text);
			expect(stopped.textContent).not.toContain("entitlement");
			expect(
				[...stopped.querySelectorAll("a")].map((a) => a.getAttribute("href")),
			).toEqual([href]);
		},
	);

	it("sends a message refused for lack of credits to the person's own computer, only when they have one", () => {
		const refusedTurn = [
			started,
			{
				seq: 2,
				at,
				conversationId: "c1",
				type: "turn.finished" as const,
				turnId: "t1",
				status: "error" as const,
				error: `${runtimeInferenceDenialMessage("monthly_credit_limit_reached")} Only 2 credits are left, and this needs at least 6.`,
				errorKind: "other" as const,
				durationMs: 1000,
			},
		];
		const fake = fakeClient("c1");
		mount(fake);
		act(() => fake.feed(refusedTurn));
		const button = () =>
			[...host.querySelectorAll("button")].find(
				({ textContent }) => textContent === "Answer on my computer",
			);
		expect(button()).toBeUndefined();
		act(() =>
			fake.set({
				state: {
					...fake.getSnapshot().state,
					models: [
						{ id: "m1", label: "Model one" },
						{ id: "claude-code", label: "Claude Code on your computer" },
					],
				},
			}),
		);
		expect(host.textContent).toContain(
			"Uses your own Claude plan, for this chat only.",
		);
		act(() => button()!.click());
		expect(sendTurns(fake)).toMatchObject([
			["sendTurn", { modelId: "claude-code", retryOfTurnId: "t1" }],
		]);
		act(() =>
			fake.set({
				state: {
					...fake.getSnapshot().state,
					models: [
						{ id: "claude-code", label: "Claude Code on your computer" },
						{ id: "codex", label: "Codex on your computer" },
					],
				},
			}),
		);
		expect(host.textContent).toContain(
			"Uses your own Claude or ChatGPT plan, for this chat only.",
		);
		act(() =>
			[...host.querySelectorAll("button")]
				.find(({ textContent }) => textContent === "Answer with Codex")!
				.click(),
		);
		expect(sendTurns(fake).at(-1)).toMatchObject([
			"sendTurn",
			{ modelId: "codex", retryOfTurnId: "t1" },
		]);
		// Once it is sent again, the refused try offers nothing more to press.
		act(() =>
			fake.feed([{ ...started, seq: 3, turnId: "t2", retryOfTurnId: "t1" }]),
		);
		expect(host.textContent).toContain(
			"No reply. The message was sent again below.",
		);
		expect(host.textContent).not.toContain("Answer with Codex");
	});
	it("keeps a person's own plan in its own chat when the list starts a new one", async () => {
		const own = { id: "claude-code", label: "Claude Code on your computer" };
		const models = [{ id: "m1", label: "Model one" }, own];
		const fake = fakeClient("c1");
		fake.set({ state: { ...fake.getSnapshot().state, models } });
		act(() => fake.feed([{ ...started, requestedModelId: own.id }]));
		const sendFromList = async (open: string | null, pick: boolean) => {
			mount(fake, undefined, undefined, { listOpen: true });
			if (pick) {
				await act(async () =>
					host
						.querySelector<HTMLButtonElement>(
							'[aria-label="Model one · Chat settings"]',
						)!
						.click(),
				);
				await act(async () =>
					document
						.querySelector<HTMLButtonElement>(
							'[aria-label="Model: Model one"]',
						)!
						.click(),
				);
				await act(async () =>
					document
						.querySelectorAll<HTMLElement>('[role="menuitemradio"]')[0]!
						.click(),
				);
			}
			if (open) {
				mount(fake, undefined, undefined, { conversationId: open });
				mount(fake, undefined, undefined, { listOpen: true });
			}
			const input = host.querySelector("textarea")!;
			await act(async () => {
				Object.getOwnPropertyDescriptor(
					HTMLTextAreaElement.prototype,
					"value",
				)!.set!.call(input, "Hello");
				input.dispatchEvent(new Event("input", { bubbles: true }));
			});
			await act(async () =>
				host.querySelector<HTMLButtonElement>('[aria-label="Send"]')!.click(),
			);
			act(() => root.render(null));
			return sendTurns(fake).at(-1);
		};
		// The open chat uses the plan; the new chat does not take it over.
		expect(await sendFromList(null, false)).toMatchObject([
			"sendTurn",
			{ newConversation: true, modelId: "m1" },
		]);
		// Picked for the new chat, the plan answers it.
		expect(await sendFromList(null, true)).toMatchObject([
			"sendTurn",
			{ newConversation: true, modelId: own.id },
		]);
		// Opening another chat instead drops the pick.
		expect(await sendFromList("c1", true)).toMatchObject([
			"sendTurn",
			{ newConversation: true, modelId: "m1" },
		]);
	});
	it("shows exhausted credit recovery beside an existing workspace chat", async () => {
		queryClient.setQueryData<unknown>(
			operationalContextQueryOptions().queryKey,
			{
				authority: { role: "member", permissions: [] },
				panelAccess: { myCredits: true },
			},
		);
		const credits = {
			accountStatus: "trial" as const,
			periodStart: "2026-12-01T00:00:00.000Z",
			periodEnd: "2027-01-01T00:00:00.000Z",
			usedCredits: 51,
			capCredits: null,
			remainingCredits: null,
		};
		const { queryKey } = myCreditsQueryOptions();
		queryClient.setQueryData(queryKey, {
			...credits,
			organizationTooLow: true,
			organizationCreditsExhausted: true,
		});
		const fake = fakeClient("c1");
		fake.set({ catchingUp: true });
		mount(fake);
		const notice = () => host.querySelector("[data-credits-low]");
		expect(notice()).toBeNull();
		let reveal: (() => void) | undefined;
		vi.mocked(requestIdleCallback).mockImplementationOnce((run) => {
			reveal = () => run({ didTimeout: false, timeRemaining: () => 50 });
			return 1;
		});
		act(() => {
			fake.feed([started]);
			fake.set({ catchingUp: false });
		});
		const turn = host.querySelector('[data-chat-turn-id="t1"]');
		expect(turn?.textContent).toContain(started.text);
		expect(notice()).toBeNull();
		expect(reveal).toBeDefined();
		act(() => reveal!());
		expect(notice()?.textContent).toContain("No Tedix credits left");
		expect(host.querySelector('[data-chat-turn-id="t1"]')).toBe(turn);
		expect(host.querySelector("textarea")?.value).toBe("");
		act(() => notice()!.querySelector("button")!.click());
		const details = document.querySelector('[role="dialog"][data-open]');
		expect(details?.textContent).toContain(
			"Tedix-funded replies need more credits before they can start.",
		);
		expect(
			[...details!.querySelectorAll("a")].map((a) => a.getAttribute("href")),
		).toEqual([
			"/account/settings/models#own-ai",
			"/team?tab=members&role=owner",
		]);
		expect(details!.textContent).not.toMatch(/\d/);
		expect(host.querySelector("textarea")!.disabled).toBe(false);
		await act(async () => {
			queryClient.setQueryData(queryKey, {
				...credits,
				organizationTooLow: false,
			});
			// React Query schedules the observer notification after the cache write.
			await new Promise((resolve) => setTimeout(resolve, 0));
		});
		await vi.waitFor(() => expect(notice()).toBeNull());
	});

	it.each([
		{ payer: "tedix", exhausted: false, warning: "A reply may not start." },
		{
			payer: "tedix",
			exhausted: true,
			warning: "Tedix-funded replies need more credits before they can start.",
		},
		{ payer: "tenant", exhausted: true, warning: null },
	] as const)(
		"shows credit guidance in a new chat with payer $payer (exhausted=$exhausted)",
		async ({ payer, exhausted, warning }) => {
			queryClient.setQueryData<unknown>(
				operationalContextQueryOptions().queryKey,
				{
					authority: { role: "member", permissions: [] },
					panelAccess: { myCredits: true },
				},
			);
			queryClient.setQueryData<unknown>(myCreditsQueryOptions().queryKey, {
				organizationTooLow: true,
				organizationCreditsExhausted: exhausted,
			});
			const fake = fakeClient(null);
			fake.set({
				state: {
					...fake.getSnapshot().state,
					models: [{ id: "m1", label: "Sample", payer }],
				},
			});
			mount(fake, undefined, undefined, {
				conversationId: null,
				initialDraft: "Hello",
			});
			const notice = host.querySelector("[data-credits-low]");
			if (warning) expect(notice?.textContent).toContain(warning);
			else expect(notice).toBeNull();
			await act(async () =>
				host.querySelector<HTMLButtonElement>('[aria-label="Send"]')!.click(),
			);
			expect(sendTurns(fake)).toEqual([
				["sendTurn", expect.objectContaining({ modelId: "m1", text: "Hello" })],
			]);
		},
	);

	it("restores the selected conversation draft before the socket connects", () => {
		sessionStorage.setItem(
			"tedix.workspace-chat.draft.ws-1.c1",
			"Saved before a reload",
		);
		const fake = fakeClient("c1");
		fake.set({
			connection: { phase: "reconnecting", attempt: 1, nextTryAt: 0 },
		});
		mount(fake);
		expect(host.querySelector("textarea")?.value).toBe("Saved before a reload");
	});

	it("loads older chat history and focuses the linked change on the shared review card", () => {
		const fake = fakeClient("c1");
		fake.feed([
			{ ...started, at: "2026-11-07T12:01:00.000Z", turnId: "newer", seq: 10 },
		]);
		fake.set({
			state: { ...fake.getSnapshot().state, hasEarlier: true },
		});
		mount(fake, undefined, undefined, { chatApproval: "target-approval" });
		expect(fake.calls).toContainEqual(["loadEarlier"]);
		act(() =>
			fake.feed([
				started,
				{
					seq: 2,
					at,
					conversationId: "c1",
					type: "approval.requested",
					turnId: "t1",
					stepId: "s1",
					approvalId: "target-approval",
					title: "New document “Drill plan”",
					reason: "staged_for_review",
					staged: { kind: "output", expiresAt: at },
				},
				{
					seq: 11,
					at,
					conversationId: "c1",
					type: "approval.requested",
					turnId: "newer",
					stepId: "s2",
					approvalId: "another-approval",
					title: "New document “Roster”",
					reason: "staged_for_review",
					staged: { kind: "output", expiresAt: at },
				},
			]),
		);
		const target = host.querySelector("#approval-target-approval");
		expect(target?.closest('[data-chat-turn-id="newer"]')).toBeTruthy();
		expect(document.activeElement).toBe(target);
	});

	it("shows the resolved project and assignee before a Work proposal is filed", () => {
		const fake = fakeClient("c1");
		mount(fake);
		act(() =>
			fake.feed([
				started,
				{
					seq: 2,
					at,
					conversationId: "c1",
					type: "approval.requested",
					turnId: "t1",
					stepId: "s1",
					approvalId: "a1",
					title: "New Work Item “Review the shortlist”",
					reason: "staged_for_review",
					staged: {
						kind: "work",
						expiresAt: at,
						work: {
							project: "Programme",
							assignee: "My review tedi",
							needsAcceptance: true,
						},
					},
				},
			]),
		);
		const card = host.querySelector("#approval-a1");
		expect(card?.textContent).toContain("Project: Programme");
		expect(card?.textContent).toContain("Who does it: My review tedi");
		expect(card?.textContent).toContain(
			"separately in Work before it can start",
		);
	});

	it.each(["applied", "unknown"] as const)(
		"keeps a staged change with result %s on the review card through Accept all",
		(status) => {
			const fake = fakeClient("c1");
			mount(fake);
			const staged: Extract<
				WorkspaceChatLedgerEvent,
				{ type: "approval.requested" }
			> = {
				seq: 2,
				at,
				conversationId: "c1",
				type: "approval.requested",
				turnId: "t1",
				stepId: "s1",
				approvalId: "a1",
				title: "New document “Drill plan”",
				reason: "staged_for_review",
				staged: { kind: "output", expiresAt: at },
			};
			act(() =>
				fake.feed([
					started,
					staged,
					{ ...staged, seq: 3, stepId: "s3", approvalId: "a3" },
					{
						...staged,
						seq: 4,
						conversationId: "c2",
						turnId: "t2",
						approvalId: "a2",
					},
				]),
			);
			const review = host.querySelector(
				'[data-testid="workspace-chat-staged-changes"]',
			);
			const acceptAll = [...(review?.querySelectorAll("button") ?? [])].find(
				(button) => button.textContent === "Accept all",
			);
			expect(acceptAll).toBeDefined();
			act(() => acceptAll?.click());
			expect(fake.calls).toContainEqual([
				"decideApprovals",
				["a1", "a3"],
				"approve",
			]);
			act(() =>
				fake.feed([
					{
						type: "approval.decided",
						seq: 5,
						at,
						conversationId: "c1",
						approvalId: "a1",
						decision: "approve",
						by: "p",
					},
					{
						type: "approval.decided",
						seq: 6,
						at,
						conversationId: "c1",
						approvalId: "a3",
						decision: "approve",
						by: "p",
					},
					{
						type: "approval.executed",
						seq: 7,
						at,
						conversationId: "c1",
						approvalId: "a1",
						status,
						...(status === "unknown"
							? { error: "Check the file before trying again." }
							: {}),
					},
				]),
			);
			expect(review?.textContent).toContain(
				status === "unknown" ? "Unknown" : "Applied",
			);
			if (status === "unknown")
				expect(review?.textContent).toContain("Check the file");
			expect(review?.textContent).toContain("All decided");
			expect(
				host.querySelector('[data-testid="workspace-chat-tray"]'),
			).toBeNull();
		},
	);

	it.each(["before", "after"] as const)(
		"renders the final reply according to whether it was recorded %s the review",
		(timing) => {
			const fake = fakeClient("c1");
			mount(fake);
			const afterReview = timing === "after";
			const turnEvent = { at, conversationId: "c1", turnId: "t1" };
			const reply = afterReview
				? "The document has been saved."
				: "Ready for review.";

			const events: WorkspaceChatLedgerEvent[] = [
				started,
				{
					...turnEvent,
					seq: 2,
					type: "approval.requested",
					stepId: "s1",
					approvalId: "a1",
					title: "New document",
					reason: "staged_for_review",
					staged: { kind: "output", expiresAt: at },
				},
				{
					...turnEvent,
					seq: 3,
					type: "assistant.delta",
					messageId: "t1",
					text: "Ready for review.",
				},
				{
					...turnEvent,
					seq: afterReview ? 6 : 4,
					type: "assistant.done",
					messageId: "t1",
					text: reply,
				},
				{
					...turnEvent,
					seq: afterReview ? 4 : 6,
					type: "approval.decided",
					approvalId: "a1",
					decision: "approve",
					by: "p",
				},
				{
					...turnEvent,
					seq: afterReview ? 5 : 7,
					type: "approval.executed",
					approvalId: "a1",
					status: "applied",
				},
				{
					...turnEvent,
					seq: afterReview ? 7 : 5,
					type: "turn.finished",
					status: "done",
					durationMs: 1000,
				},
			];
			act(() => fake.feed(events.sort((a, b) => a.seq - b.seq)));

			const prose = host.querySelector(
				".workspace-chat-reply .workspace-chat-prose",
			);
			expect(prose?.textContent).toContain("Applied: New document");
			const disclosure = [...host.querySelectorAll("button")].find(
				(button) => button.textContent === "Reply before review",
			);
			if (afterReview) {
				expect(disclosure).toBeUndefined();
				expect(
					host.querySelector(".workspace-chat-prose[data-streaming='false']")
						?.textContent,
				).toContain(reply);
			} else {
				expect(disclosure?.getAttribute("aria-expanded")).toBe("false");
				act(() => disclosure?.click());
				expect(prose?.textContent).toContain(reply);
			}
		},
	);

	it("names each Approve and Deny button after its item", () => {
		const fake = fakeClient("c1");
		mount(fake);
		const proposal = (seq: number, approvalId: string, target: string) =>
			({
				seq,
				at,
				conversationId: "c1",
				type: "approval.requested",
				turnId: "t1",
				stepId: `s-${approvalId}`,
				approvalId,
				title: "Creating a new output",
				reason: "Policy requires a person.",
				input: { title: target },
			}) satisfies WorkspaceChatLedgerEvent;
		act(() =>
			fake.feed([
				started,
				proposal(2, "a1", "Budget"),
				proposal(3, "a2", "Forecast"),
			]),
		);
		const named = (name: string) =>
			host.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`);
		expect(named("Approve creating Budget")).not.toBeNull();
		act(() => named("Deny creating Forecast")?.click());
		expect(fake.calls).toContainEqual(["decideApproval", "a2", "deny"]);
	});
});

it("edits from an earlier message only after the warning, and forks from a reply", async () => {
	const fake = fakeClient("c1");
	const opened = vi.fn();
	fake.feed([
		started,
		{
			type: "assistant.done",
			seq: 2,
			at,
			conversationId: "c1",
			turnId: "t1",
			messageId: "t1",
			text: "Three are open.",
		},
		{
			type: "turn.finished",
			seq: 3,
			at,
			conversationId: "c1",
			turnId: "t1",
			status: "done",
			durationMs: 1,
		},
		{ ...started, seq: 4, turnId: "t2", text: "Close them all" },
		{
			type: "turn.finished",
			seq: 5,
			at,
			conversationId: "c1",
			turnId: "t2",
			status: "done",
			durationMs: 1,
		},
	]);
	fake.set({ state: { ...fake.getSnapshot().state, viewerId: "p" } });
	mount(fake, undefined, undefined, { onSelectConversation: opened });
	const press = async (selector: string) =>
		act(async () => {
			document.querySelector<HTMLButtonElement>(selector)!.click();
		});

	await press('[aria-label="Edit from here"]');
	expect(document.body.textContent).toContain("are not undone");
	expect(fake.calls).not.toContainEqual(["changeHistory", "rewind", "t1"]);
	await act(async () => {
		Array.from(document.querySelectorAll("button"))
			.filter((button) => button.textContent === "Edit from here")
			.at(-1)!
			.click();
	});
	expect(fake.calls).toContainEqual(["changeHistory", "rewind", "t1"]);
	await vi.waitFor(() =>
		expect(host.querySelector("textarea")!.value).toBe(
			"How many challenges are open?",
		),
	);

	await press('[aria-label="More reply actions"]');
	await press('[aria-label="Fork from here"]');
	expect(fake.calls).toContainEqual(["changeHistory", "fork", "t1"]);
	expect(opened).toHaveBeenCalledWith("c1");
});

it("shows two models' answers to one question, stops both and keeps one", async () => {
	const first = fakeClient("c1");
	first.feed([started]);
	const second = fakeClient("c2");
	second.feed([{ ...started, conversationId: "c2", turnId: "t2" }]);
	recordChatCompare("ws-compare", [
		{ conversationId: "c1", turnId: "t1", modelId: "model-a" },
		{ conversationId: "c2", turnId: "t2", modelId: "model-b" },
	]);
	const opened = vi.fn();
	await act(async () => {
		mount(first, undefined, undefined, {
			workspaceId: "ws-compare",
			createClient: (options) =>
				(options.conversationId === "c2" ? second : first).createClient(
					options,
				),
			onSelectConversation: opened,
		});
	});
	const button = (name: string) =>
		[...host.querySelectorAll<HTMLButtonElement>("button")].filter(
			(item) => item.textContent === name,
		);
	expect(
		host.querySelectorAll('[data-testid="chat-compare-answer"]'),
	).toHaveLength(2);

	act(() => button("Stop")[0]!.click());
	expect(first.calls).toContainEqual(["cancelTurn", "t1"]);
	expect(second.calls).toContainEqual(["cancelTurn", "t2"]);

	act(() => {
		for (const [fake, conversationId, turnId] of [
			[first, "c1", "t1"],
			[second, "c2", "t2"],
		] as const)
			fake.feed([
				{
					seq: 2,
					at,
					conversationId,
					turnId,
					type: "turn.finished",
					status: "cancelled",
					durationMs: 5,
				},
			]);
	});
	act(() => button("Keep this answer")[1]!.click());
	expect(opened).toHaveBeenCalledWith("c2");
	expect(host.querySelector('[data-testid="chat-compare"]')).toBeNull();
});
