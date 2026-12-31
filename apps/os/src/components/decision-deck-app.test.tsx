import { DEFAULT_OS_USER_PREFERENCES } from "@tedix/api-contract/schemas/user-settings";
import { DecisionLearningConfigSchema } from "@tedix/api-contract/schemas/decision-learning";
import type { LearningInteractionEvent } from "@tedix/api-contract/schemas/learning-feedback";
import { learnDecisions } from "@tedix/api-contract/utils/decision-learning";
import { act, useContext, useState } from "react";
import { OptimisticDeckDecisionContext } from "@/lib/optimistic-deck-decision";
import { toast } from "@/components/kumo/toast";
import { CardFaceContext, DeckDraftContext } from "./deck-presentation-context";
import { ProposerContext } from "./feed-deck-primitives";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { DecisionDeckConfigSchema } from "@tedix/api-contract/schemas/os-decision-deck";
import { WorkInteractionInboxRowSchema } from "@tedix/api-contract/schemas/work-interaction-queries";
import { DECISION_DECK_EXAMPLES } from "../../dev/decision-deck-fixture";
import { DecisionDeckApp } from "./decision-deck-app";
import { DecisionLearningFeedback } from "./decision-learning-feedback";
import { DeckAttentionMetrics } from "./deck-attention-metrics";
import { DecisionCardPresentationSchema } from "@tedix/api-contract/schemas/decision-card-presentation";
import { osQuery } from "@/lib/os-query-options";
import { OS_COPY } from "@/shared/os-copy";
import { pendingApprovalsQueryOptions } from "@/lib/query-options/approvals";
import { projectListQueryOptions } from "@/lib/query-options/projects";
import { workInteractionDetailQueryOptions } from "@/lib/query-options/work-operations";
import {
	operationalContextQueryOptions,
	userProfileQueryOptions,
	userPreferencesQueryOptions,
} from "@/lib/query-options/admin";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@/lib/api", async (original) => {
	const actual = await original<typeof import("@/lib/api")>();
	return {
		...actual,
		osApi: new Proxy(actual.osApi, {
			get: (target, key) =>
				key === "workInteractions"
					? new Proxy(actual.osApi.workInteractions, {
							get: (target, key) => {
								if (key === "dismissReminders") return writes.dismissReminders;
								if (key === "listInbox")
									return (
										...args: Parameters<
											typeof actual.osApi.workInteractions.listInbox
										>
									) =>
										writes.listInbox.getMockImplementation()
											? writes.listInbox(...args)
											: actual.osApi.workInteractions.listInbox(...args);
								return key === "refreshDecisionSources"
									? async () => ({ created: 0, scanned: 0, hasMore: false })
									: Reflect.get(target, key);
							},
						})
					: key === "attention"
						? {
								getDeckCard: writes.getCard,
								getDeckPipelineStatus: vi.fn(async () => ({
									lastCleanedAt: null,
									stale: false,
									staleAfterHours: 2,
									lastSweep: null,
									metrics: null,
									rules: [],
								})),
							}
						: key === "agentTurnTriage"
							? { listLessons: vi.fn(async () => ({ lessons: [] })) }
							: key === "learningFeedback"
								? {
										recordInteraction: writes.record,
										recordDeckRoutings: writes.routings,
										recordExposure: vi.fn(async () => ({
											id: "fictional-exposure",
										})),
										// The Deck visit receipt invalidates learning reads; refetches
										// must return the seeded state, not drop it.
										listInteractions: writes.listInteractions,
										getCalibration:
											actual.osApi.learningFeedback.getCalibration,
										getInstrumentation:
											actual.osApi.learningFeedback.getInstrumentation,
										model: vi.fn(async () => writes.learning.model),
										correct: writes.correct,
									}
								: Reflect.get(target, key),
		}),
	};
});
const writes = vi.hoisted(() => {
	const learning = {
		events: [] as LearningInteractionEvent[],
		model: undefined as ReturnType<typeof learnDecisions> | undefined,
	};
	return {
		save: vi.fn(),
		getCard: vi.fn(),
		dismissReminders: vi.fn(),
		listInbox: vi.fn(),
		record: vi.fn(async (_input: { surface?: string }) => ({})),
		correct: vi.fn(),
		routings: vi.fn(async (_input: { routes: { id: string }[] }) => ({})),
		listInteractions: vi.fn(async () => ({ events: learning.events })),
		learning,
	};
});
vi.mock("@/components/kumo/toast", () => ({
	toast: { success: vi.fn(), error: vi.fn() },
}));
vi.mock("./work-decision-stack", () => ({
	ApprovalDecisionCard: () => <p>Live approval</p>,
}));
vi.mock("./work-interaction-decision-card", () => ({
	WorkInteractionDecisionCard: ({
		requestId,
		onNext,
	}: {
		requestId: string;
		onNext: () => void;
	}) => {
		const face = useContext(CardFaceContext);
		const proposer = useContext(ProposerContext);
		const save = useContext(OptimisticDeckDecisionContext);
		const store = useContext(DeckDraftContext);
		const [draft, setDraft] = useState(
			() => store?.read(store.key)?.draft ?? "",
		);
		return (
			<>
				<p>Live request {requestId}</p>
				<p data-face-title data-card-density={face?.preferences?.density}>
					{face?.presentation?.title}
				</p>
				<p>{proposer.project}</p>
				<button onClick={onNext}>Skip linked preview</button>
				<textarea
					aria-label="Fictional draft"
					value={draft}
					onChange={(event) => {
						setDraft(event.target.value);
						store?.write(store.key, { draft: event.target.value });
					}}
				/>
				<button
					onClick={() => {
						void save?.(() => writes.save(draft), {
							answer: { id: "reply", label: "Reply" },
						}).catch(() => {});
					}}
				>
					Save fictional draft
				</button>
			</>
		);
	},
}));
let root: ReturnType<typeof createRoot>;
let client: QueryClient;
let host: HTMLDivElement;
afterEach(async () => {
	await act(async () => root?.unmount());
	client?.clear();
	sessionStorage.clear();
	localStorage.clear();
	globalThis.history.replaceState(null, "", globalThis.location.pathname);
	host?.remove();
	vi.clearAllTimers();
	vi.useRealTimers();
	vi.restoreAllMocks();
	writes.dismissReminders.mockReset();
	writes.correct.mockReset();
	writes.listInbox.mockReset();
	writes.listInteractions.mockReset();
});
function createClient() {
	client = new QueryClient({
		defaultOptions: { queries: { staleTime: Infinity, retry: false } },
	});
	return client;
}
async function render(ui: React.ReactNode) {
	if (!host?.isConnected) {
		host = document.createElement("div");
		document.body.append(host);
		root = createRoot(host);
	}
	await act(async () =>
		root.render(
			<QueryClientProvider client={client}>{ui}</QueryClientProvider>,
		),
	);
}
async function mount(
	input: {
		rows?: ReturnType<typeof WorkInteractionInboxRowSchema.parse>[];
		budget?: number;
		cardLayout?: "compact" | "full";
	} = {},
) {
	createClient().setQueryData(userPreferencesQueryOptions().queryKey, {
		preferences: { ...DEFAULT_OS_USER_PREFERENCES, timezone: "Europe/Berlin" },
		source: "stored",
		revision: 1,
		updatedAt: "2026-12-01T00:00:00.000Z",
	});
	writes.learning.events = [];
	writes.learning.model = learnDecisions({
		organizationId: "fictional-acme",
		personId: "fictional-acme-user",
		events: [],
		config: DecisionLearningConfigSchema.parse({}),
		now: new Date(),
	});
	client.setQueryData(
		osQuery.learningFeedback.listInteractions.queryOptions({
			input: { scopeKind: "personal", limit: 200 },
		}).queryKey,
		{ events: writes.learning.events },
	);
	client.setQueryData(
		osQuery.learningFeedback.model.queryOptions({ input: {} }).queryKey,
		writes.learning.model,
	);
	client.setQueryData(
		osQuery.workInteractions.listInbox.queryOptions({
			input: {
				projectId: undefined,
				limit: 50,
				states: ["open"],
				decisionKind: "approval",
			},
		}).queryKey,
		{
			data: [],
			hasMore: false,
			nextCursor: null,
			observedAt: new Date().toISOString(),
		},
	);
	for (const row of input.rows ?? [])
		client.setQueryData(
			osQuery.attention.getDeckCard.queryOptions({
				input: { cardId: row.request.id, projectId: undefined, limit: 100 },
			}).queryKey,
			{
				id: row.request.id,
				kind: "proposal",
				label: row.request.subject,
				project: row.request.projectId ?? "Unfiled",
				urgency: "later",
				decision: null,
				source: "/work",
				requestedAt: row.request.requestedAt,
				dueAt: row.request.dueAt,
				score: 0,
				interaction: row,
				presentation:
					DecisionCardPresentationSchema.safeParse(
						row.request.metadata.cardPresentation,
					).data ?? null,
			},
		);
	for (const state of ["open", "resolved"] as const)
		client.setQueryData(
			osQuery.workInteractions.listInbox.queryOptions({
				input: {
					projectId: undefined,
					limit: 50,
					states: [state],
				},
			}).queryKey,
			{
				data: state === "open" ? (input.rows ?? []) : [],
				hasMore: false,
				nextCursor: null,
				observedAt: "2026-10-17T10:00:00.000Z",
			},
		);
	client.setQueryData(
		osQuery.workApprovals.listInbox.queryOptions({
			input: { projectId: undefined, limit: 50, statuses: ["pending"] },
		}).queryKey,
		{
			data: [],
			hasMore: false,
			nextCursor: null,
			observedAt: "2026-10-17T12:00:00Z",
		},
	);
	client.setQueryData(pendingApprovalsQueryOptions().queryKey, {
		data: [],
		pagination: { limit: 50, offset: 0, total: 0, hasMore: false },
	});
	client.setQueryData(projectListQueryOptions(100).queryKey, {
		data: [],
		pagination: { limit: 100, offset: 0, total: 0, hasMore: false },
	});
	client.setQueryData<unknown>(operationalContextQueryOptions().queryKey, {
		authority: { permissions: [] },
	});
	client.setQueryData(userProfileQueryOptions().queryKey, {
		welcomeCompleted: true,
		id: "fictional-acme-user",
		email: "morgan@example.com",
		name: "Morgan",
		avatarUrl: null,
		revision: 0,
		updatedAt: "2026-12-01T00:00:00.000Z",
	});
	await render(
		<DecisionDeckApp
			config={DecisionDeckConfigSchema.parse({
				version: 1,
				examples: DECISION_DECK_EXAMPLES,
				dailyAttentionBudget: input.budget,
				cardLayout: input.cardLayout,
			})}
		/>,
	);
}
async function click(text: string, scope: ParentNode = document) {
	const button = [...scope.querySelectorAll("button")].find(
		(button) =>
			(button.getAttribute("aria-label") ?? button.textContent?.trim()) ===
			text,
	);
	expect(button).toBeDefined();
	await act(async () => button!.click());
}

async function key(key: string) {
	await act(async () =>
		host
			.querySelector("section")!
			.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })),
	);
}

it("offers one history action for an unmatched search on an empty queue", async () => {
	await mount();
	writes.listInbox.mockResolvedValue({
		data: [],
		hasMore: false,
		nextCursor: null,
		observedAt: "2026-12-01T00:00:00.000Z",
	});
	const search = host.querySelector<HTMLInputElement>(
		'input[aria-label="Find decisions"]',
	)!;
	const changeSearch = (value: string) =>
		act(async () => {
			Object.getOwnPropertyDescriptor(
				HTMLInputElement.prototype,
				"value",
			)!.set!.call(search, value);
			search.dispatchEvent(new Event("input", { bubbles: true }));
		});
	const historyActions = () =>
		[...host.querySelectorAll("a, button")]
			.map((control) => control.textContent?.trim())
			.filter(
				(label) =>
					label === "Search decision history" ||
					label === OS_COPY.feedDeckVisual.decisionHistory,
			);

	expect(host.textContent).toContain(OS_COPY.feedDeckVisual.clear);
	await changeSearch("unmatched purchase");
	expect(host.textContent).toContain(OS_COPY.decisionDeck.noMatches);
	expect(host.textContent).not.toContain(OS_COPY.feedDeckVisual.clear);
	expect(historyActions()).toEqual(["Search decision history"]);

	await changeSearch("");
	expect(host.textContent).toContain(OS_COPY.feedDeckVisual.nothingWaiting);
	expect(historyActions()).toEqual([OS_COPY.feedDeckVisual.decisionHistory]);

	await changeSearch("unmatched purchase");
	await click("Search decision history");
	await vi.waitFor(() => {
		expect(host.textContent).toContain(OS_COPY.decisionDeck.noMatches);
	});
	expect(search.value).toBe("unmatched purchase");
	expect(historyActions()).toEqual([]);
});

it("shows a history read failure and reloads history on Retry", async () => {
	await mount();
	const emptyInbox = {
		data: [],
		hasMore: false,
		nextCursor: null,
		observedAt: "2026-12-01T00:00:00.000Z",
	};
	const readHistory = vi
		.fn(async () => emptyInbox)
		.mockRejectedValueOnce(
			Object.assign(new Error("History unavailable"), {
				traceId: "0123456789abcdef",
			}),
		);
	writes.listInbox.mockImplementation((input) =>
		input.states.includes("expired")
			? readHistory()
			: Promise.resolve(emptyInbox),
	);

	const notice = () => host.querySelector('[role="alert"].fd-source-error');
	await click("Filter");
	await click("Decision history");
	await vi.waitFor(async () => {
		await act(async () => {});
		expect(notice()).not.toBeNull();
	});
	expect(notice()?.textContent).toContain("Tedix couldn't load this view");
	expect(notice()?.textContent).toContain(
		"Support reference: 0123456789abcdef",
	);
	await click("Try again", notice()!);
	expect(readHistory).toHaveBeenCalledTimes(2);
	await vi.waitFor(async () => {
		await act(async () => {});
		expect(notice()?.textContent ?? "").not.toContain("0123456789abcdef");
	});
});

it("disables Undo after correcting a receipt and leaves other receipts undoable", async () => {
	writes.correct.mockResolvedValue({ id: "fictional-correction" });
	const config = DecisionLearningConfigSchema.parse({ enabled: true });
	const model = learnDecisions({
		organizationId: "fictional-acme",
		personId: "fictional-acme-user",
		events: [],
		config,
		now: new Date(),
	});
	writes.learning.model = {
		...model,
		receipts: ["first", "second"].map((eventId) => ({
			eventId,
			classId: "supplier",
			eventKind: "accepted",
			choice: "yes",
			shortened: false,
		})),
	};
	createClient().setQueryData(
		osQuery.learningFeedback.model.queryOptions({ input: {} }).queryKey,
		writes.learning.model,
	);
	const renderReceipt = (eventId: string) =>
		render(<DecisionLearningFeedback eventId={eventId} />);

	await renderReceipt("first");
	await click(OS_COPY.learning.undo, host);
	expect(host.querySelector("button")?.disabled).toBe(true);
	await click(OS_COPY.learning.undo, host);
	expect(writes.correct).toHaveBeenCalledExactlyOnceWith({
		eventId: "first",
		clientEventId: expect.any(String),
	});

	await renderReceipt("second");
	expect(host.querySelector("button")?.disabled).toBe(false);
	await renderReceipt("first");
	expect(host.querySelector("button")?.disabled).toBe(true);
});

it("shows a skeleton under the attention metrics title until the query resolves", async () => {
	const result = Promise.withResolvers<{
		events: LearningInteractionEvent[];
	}>();
	writes.listInteractions.mockReturnValueOnce(result.promise);
	createClient();
	await render(<DeckAttentionMetrics />);

	const panel = () => host.querySelector('[aria-label="Decision attention"]');
	expect(panel()?.querySelector('[data-slot="skeleton"]')).toBeTruthy();

	result.resolve({ events: [] });
	await vi.waitFor(async () => {
		await act(async () => {});
		expect(panel()?.querySelector('[data-slot="metric-item"]')).toBeTruthy();
		expect(panel()?.querySelector('[data-slot="skeleton"]')).toBeNull();
	});
});

it("retries attention metrics after a failed load", async () => {
	createClient();
	writes.listInteractions.mockRejectedValueOnce(
		new Error("Temporary metrics failure"),
	);
	writes.learning.events = [
		{
			id: "fictional-action",
			organizationId: "fictional-acme",
			actorType: "user",
			actorId: "fictional-acme-user",
			tediId: null,
			clientEventId: "fictional-action",
			signalClass: "quality",
			eventKind: "accepted",
			scopeKind: "personal",
			scopeId: "fictional-acme-user",
			issueKey: null,
			surface: "decision_deck_action",
			targetType: null,
			targetId: null,
			threadId: null,
			runId: null,
			metadata: { firstViewedAt: 0, elapsedMs: 1_500_000 },
			occurredAt: "2026-08-03T12:00:00Z",
			createdAt: "2026-08-03T12:00:00Z",
		},
	];

	await render(<DeckAttentionMetrics />);
	await vi.waitFor(async () => {
		await act(async () => {});
		expect(host.textContent).toContain(
			"Decision attention could not be loaded.",
		);
	});
	await click("Try again", host);
	await vi.waitFor(async () => {
		await act(async () => {});
		const medianTile = host.querySelector(
			'[aria-label="Decision attention"] [data-slot="metric-item"]',
		);
		expect(medianTile?.textContent ?? "").toContain("25m");
	});
});

it("requires confirmation after a consequential right swipe or keyboard approval", async () => {
	const respond = vi
		.spyOn(globalThis, "fetch")
		.mockRejectedValue(new Error("Unexpected network in practice"));
	await mount();
	await click("Filter");
	await click("Try examples");
	await key("y");
	expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();
	expect(respond).not.toHaveBeenCalled();
});

const linkedRow = (id: string, subject: string, canRespond = true) =>
	WorkInteractionInboxRowSchema.parse({
		request: {
			id,
			orgId: "22222222-2222-4222-8222-222222222222",
			workItemId: null,
			caseId: null,
			projectId: null,
			creatorSessionId: null,
			state: "open",
			requestedAt: id.startsWith("1")
				? "2026-10-17T10:00:00Z"
				: "2026-10-17T09:00:00Z",
			dueAt: null,
			expiresAt: null,
			resolvedAt: null,
			metadata: { decisionClass: "opportunity.supplier" },
			subject,
			prompt: "Review this fictional supplier proposal.",
			kind: "question",
			version: 1,
			creatorType: "user",
			creatorId: "fictional-asker",
			requestedFromType: "user",
			requestedFromId: "fictional-acme-user",
		},
		effectiveState: "open",
		canRespond,
		canCancel: false,
		workItem: null,
		responseCount: 0,
	});

it("puts the saved response on the history card without opening its details", async () => {
	await mount({ cardLayout: "compact" });
	const row = linkedRow("11111111-1111-4111-8111-111111111111", "Pick a badge");
	const at = "2026-10-17T10:10:00Z";
	const request = {
		...row.request,
		state: "resolved" as const,
		resolvedAt: at,
	};
	const closed = {
		...row,
		request,
		effectiveState: "resolved" as const,
		canRespond: false,
	};
	client.setQueryData(workInteractionDetailQueryOptions(request.id).queryKey, {
		...closed,
		responses: {
			data: [
				{
					id: "33333333-3333-4333-8333-333333333333",
					requestId: request.id,
					responseKind: "answer",
					body: "Paper badges: Use recycled cardstock.",
					artifactRef: null,
					artifactVersion: null,
					artifactDigest: null,
					resolvesRequest: true,
					respondedByType: "user",
					respondedById: "fictional-acme-user",
					respondedBySessionId: null,
					respondedAt: at,
					metadata: { cardAction: "paper", decisionChoice: "approve" },
				},
			],
			nextCursor: null,
			hasMore: false,
		},
	});
	writes.listInbox.mockImplementation((input) =>
		Promise.resolve({
			data: input.states.includes("expired") ? [closed] : [],
			hasMore: false,
			nextCursor: null,
			observedAt: at,
		}),
	);
	await click("Filter");
	await click("Decision history");
	await vi.waitFor(async () => {
		await act(async () => {});
		const outcome = host.querySelector("[data-decision-outcome]");
		expect(outcome?.textContent).toContain(
			"Paper badges: Use recycled cardstock.",
		);
		expect(outcome?.closest("[hidden], details:not([open])")).toBeNull();
	});
});

it("closes automatic reminders only after confirmation and refreshes the Inbox", async () => {
	const decision = linkedRow(
		"33333333-3333-4333-8333-333333333333",
		"Supplier review",
	);
	const reminders = [
		linkedRow("11111111-1111-4111-8111-111111111111", "First follow-up"),
		linkedRow("22222222-2222-4222-8222-222222222222", "Second follow-up"),
	];
	for (const { request } of reminders)
		request.metadata.source = "commitment_followup";
	const requestIds = reminders.map(({ request }) => request.id);
	let rows = [...reminders, decision];
	writes.listInbox.mockImplementation(async () => ({
		data: rows,
		hasMore: false,
		nextCursor: null,
		observedAt: new Date().toISOString(),
	}));
	writes.dismissReminders.mockImplementation(async () => {
		rows = [decision];
		return { dismissed: requestIds };
	});
	await mount({ rows });

	await click("Close all reminders");
	const dialog = document.querySelector('[role="alertdialog"]')!;
	await click("Cancel", dialog);
	expect(writes.dismissReminders).not.toHaveBeenCalled();

	await click("Close all reminders");
	await click(
		"Close all reminders",
		document.querySelector('[role="alertdialog"]')!,
	);
	expect(writes.dismissReminders).toHaveBeenCalledExactlyOnceWith({
		requestIds,
	});
	await vi.waitFor(async () => {
		await act(async () => {});
		expect(host.querySelector("[data-deck-reminders]")).toBeNull();
	});
	expect(host.textContent).toContain(`Live request ${decision.request.id}`);
});

it("shows the server's reason when closing reminders fails", async () => {
	const reminder = linkedRow(
		"11111111-1111-4111-8111-111111111111",
		"First follow-up",
	);
	reminder.request.metadata.source = "commitment_followup";
	const reason = "You do not have permission to close these reminders.";
	writes.dismissReminders.mockRejectedValueOnce(new Error(reason));
	await mount({ rows: [reminder] });

	await click("Close all reminders");
	await click(
		"Close all reminders",
		document.querySelector('[role="alertdialog"]')!,
	);
	await vi.waitFor(() => expect(toast.error).toHaveBeenCalledWith(reason));
});

it("uses the organization's card layout until the person saves their own", async () => {
	const decision = linkedRow(
		"11111111-1111-4111-8111-111111111111",
		"Supplier review",
	);
	await mount({ rows: [decision], cardLayout: "compact" });
	const density = () =>
		host.querySelector("[data-face-title]")?.getAttribute("data-card-density");
	expect(density()).toBe("compact");

	await act(async () => {
		client.setQueryData(
			userPreferencesQueryOptions().queryKey,
			(current) =>
				current && {
					...current,
					preferences: {
						...current.preferences,
						decisionCards: { density: "full" as const },
					},
				},
		);
	});
	await vi.waitFor(() => expect(density()).toBe("full"));
});

it("does not substitute another card when the linked request is not actionable for this person", async () => {
	vi.spyOn(globalThis, "fetch").mockRejectedValue(
		new Error("No live requests in the fixture"),
	);
	const first = linkedRow(
		"11111111-1111-4111-8111-111111111111",
		"First fictional supplier",
	);
	const target = linkedRow(
		"33333333-3333-4333-8333-333333333333",
		"Unavailable fictional supplier",
		false,
	);
	globalThis.history.replaceState(null, "", `#card=${target.request.id}`);
	await mount({ rows: [first, target], budget: 1 });
	expect(host.textContent).toContain(
		"That decision is no longer available in this view.",
	);
	expect(host.textContent).not.toContain("Live request");
});

it("shows the next card while a save is pending and restores the failed card with its edited text", async () => {
	vi.spyOn(globalThis, "fetch").mockRejectedValue(
		new Error("Fixture read unavailable"),
	);
	const first = linkedRow(
		"11111111-1111-4111-8111-111111111111",
		"Fictional supplier review",
	);
	const second = linkedRow(
		"33333333-3333-4333-8333-333333333333",
		"Fictional invoice review",
	);
	await mount({ rows: [first, second] });
	expect(host.textContent).toContain(`Live request ${first.request.id}`);
	const editor = host.querySelector<HTMLTextAreaElement>(
		'[aria-label="Fictional draft"]',
	)!;
	await act(async () => {
		const setter = Object.getOwnPropertyDescriptor(
			HTMLTextAreaElement.prototype,
			"value",
		)!.set!;
		setter.call(editor, "Keep my supplier changes");
		editor.dispatchEvent(new Event("input", { bubbles: true }));
	});
	let reject!: (error: Error) => void;
	writes.save.mockImplementation(
		() =>
			new Promise((_, no) => {
				reject = no;
			}),
	);
	await click("Save fictional draft");
	expect(writes.save).toHaveBeenCalledWith("Keep my supplier changes");
	expect(host.textContent).toContain(`Live request ${second.request.id}`);
	expect(host.textContent).not.toContain(`Live request ${first.request.id}`);
	expect(host.textContent).not.toContain("Saved:");
	await act(async () => reject(new Error("Failed to fetch")));
	expect(host.textContent).toContain(`Live request ${first.request.id}`);
	expect(host.textContent).not.toContain("Saved:");
	expect(
		host.querySelector<HTMLTextAreaElement>('[aria-label="Fictional draft"]')
			?.value,
	).toBe("Keep my supplier changes");
	expect(toast.error).toHaveBeenCalledWith(
		"Your decision could not be saved. Try again.",
	);
});

it("keeps a confirmed answer and its request link visible after advancing", async () => {
	const first = linkedRow(
		"11111111-1111-4111-8111-111111111111",
		"Fictional supplier review",
	);
	const second = linkedRow(
		"33333333-3333-4333-8333-333333333333",
		"Fictional invoice review",
	);
	vi.spyOn(globalThis, "fetch").mockRejectedValue(
		new Error("Fixture read unavailable"),
	);
	writes.save.mockResolvedValueOnce({ response: { body: "My answer" } });
	await mount({ rows: [first, second] });
	await click("Save fictional draft");
	expect(host.textContent).toContain(`Live request ${second.request.id}`);
	expect(host.textContent).toContain("Saved: Reply");
	const link = [...host.querySelectorAll("a")].find(
		(anchor) => anchor.textContent?.trim() === "View request",
	);
	expect(link?.getAttribute("href")).toBe(
		`/work/interactions/${first.request.id}`,
	);
	expect(
		link?.parentElement?.parentElement?.querySelector("button"),
	).toBeNull();
});
