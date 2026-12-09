import { DEFAULT_OS_USER_PREFERENCES } from "@tedix/api-contract/schemas/user-settings";
import { DecisionLearningConfigSchema } from "@tedix/api-contract/schemas/decision-learning";
import type { LearningInteractionEvent } from "@tedix/api-contract/schemas/learning-feedback";
import { learnDecisions } from "@tedix/api-contract/utils/decision-learning";
import { act, useContext, useLayoutEffect, useState } from "react";
import { OptimisticDeckDecisionContext } from "@/lib/optimistic-deck-decision";
import { useDeckCount } from "@/lib/use-deck-count";
import { useDecisionInbox } from "@/lib/use-decision-inbox";
import { toast } from "@/components/kumo/toast";
import { CardFaceContext, DeckDraftContext } from "./deck-presentation-context";
import { ProposerContext, ShortcutTooltip } from "./feed-deck-primitives";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { DecisionDeckConfigSchema } from "@tedix/api-contract/schemas/os-decision-deck";
import { WorkInteractionInboxRowSchema } from "@tedix/api-contract/schemas/work-interactions";
import { DECISION_DECK_EXAMPLES } from "../../dev/decision-deck-fixture";
import { DecisionDeckApp } from "./decision-deck-app";
import { DecisionCardPresentationSchema } from "@tedix/api-contract/schemas/decision-card-presentation";
import { retryWorkRead, workRetryDelay } from "@/lib/work-refresh";
import {
	osQuery,
	pendingApprovalsQueryOptions,
	projectListQueryOptions,
	userProfileQueryOptions,
	userPreferencesQueryOptions,
} from "@/lib/os-query-options";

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
							get: (target, key) =>
								key === "refreshDecisionSources"
									? async () => ({ created: 0, scanned: 0, hasMore: false })
									: Reflect.get(target, key),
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
										listInteractions: vi.fn(async () => ({
											events: writes.learning.events,
										})),
										getCalibration:
											actual.osApi.learningFeedback.getCalibration,
										getInstrumentation:
											actual.osApi.learningFeedback.getInstrumentation,
										model: vi.fn(async () => writes.learning.model),
										correct: vi.fn(),
									}
								: Reflect.get(target, key),
		}),
	};
});
const writes = vi.hoisted(() => ({
	save: vi.fn(),
	getCard: vi.fn(),
	record: vi.fn(async (_input: { surface?: string }) => ({})),
	routings: vi.fn(async (_input: { routes: { id: string }[] }) => ({})),
	learning: {
		events: [] as LearningInteractionEvent[],
		model: undefined as ReturnType<typeof learnDecisions> | undefined,
	},
}));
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
				<p data-face-title>{face?.presentation?.title}</p>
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
						void save?.(() => writes.save(draft)).catch(() => {});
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
});
async function mount(
	input: {
		rows?: ReturnType<typeof WorkInteractionInboxRowSchema.parse>[];
		budget?: number;
		project?: { id: string; name: string };
		uncachedFace?: boolean;
		events?: LearningInteractionEvent[];
	} = {},
) {
	client = new QueryClient({
		defaultOptions: {
			queries: {
				staleTime: Infinity,
				// Face-read tests use the app's read retry policy from router.tsx.
				...(input.uncachedFace
					? { retry: retryWorkRead, retryDelay: workRetryDelay }
					: { retry: false }),
			},
		},
	});
	client.setQueryData(userPreferencesQueryOptions().queryKey, {
		preferences: { ...DEFAULT_OS_USER_PREFERENCES, timezone: "Europe/Berlin" },
		source: "stored",
		revision: 1,
		updatedAt: null,
	});
	writes.learning.events = input.events ?? [];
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
	for (const row of input.uncachedFace ? [] : (input.rows ?? []))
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
					limit: state === "open" ? 5 : 50,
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
	if (input.project)
		client.setQueryData(
			osQuery.projects.get.queryOptions({ input: { id: input.project.id } })
				.queryKey,
			{
				...input.project,
				orgId: "22222222-2222-4222-8222-222222222222",
				key: "PART",
				description: null,
				status: "active",
				leadTediId: null,
				ownerUserId: null,
				objectiveId: null,
				objective: null,
				targetDate: null,
				metadata: null,
				createdAt: "2026-10-19T00:00:00.000Z",
				updatedAt: null,
				archivedAt: null,
				archivedFromStatus: null,
			},
		);
	client.setQueryData(userProfileQueryOptions().queryKey, {
		welcomeCompleted: true,
		id: "fictional-acme-user",
		email: "morgan@example.com",
		name: "Morgan",
		avatarUrl: null,
		revision: 0,
		updatedAt: null,
	});
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(async () =>
		root.render(
			<QueryClientProvider client={client}>
				<DecisionDeckApp
					config={DecisionDeckConfigSchema.parse({
						version: 1,
						examples: DECISION_DECK_EXAMPLES,
						dailyAttentionBudget: input.budget,
					})}
				/>
			</QueryClientProvider>,
		),
	);
}
async function click(text: string) {
	const button = [...document.querySelectorAll("button")].find(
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

it("browses all six practice kinds, explains the choice and never submits a real decision", async () => {
	const respond = vi
		.spyOn(globalThis, "fetch")
		.mockRejectedValue(new Error("Unexpected network in practice"));
	await mount();
	await click("Try examples");
	expect(host.textContent).toContain("Practice only");
	for (const example of DECISION_DECK_EXAMPLES) {
		expect(host.textContent).toContain(example.proposal);
		expect(host.textContent).not.toContain("unchanged approvals");
		expect(host.textContent).not.toContain("Target:");
		await click("Why am I seeing this");
		expect(
			document.querySelector("[data-decision-context]")?.textContent,
		).toContain("Prefer a bounded next step with evidence");
		await act(async () => {
			document
				.querySelector<HTMLButtonElement>(
					'[aria-label="Close decision context"]',
				)!
				.click();
			host
				.querySelector("section")!
				.dispatchEvent(
					new KeyboardEvent("keydown", { key: "j", bubbles: true }),
				);
		});
	}
	expect(host.textContent).toContain("All clear");
	expect(host.textContent).not.toContain("0 decided today");
	expect(host.querySelector(".fd-decision")).toBeNull();
	expect(host.querySelector(".fd-closure")).not.toBeNull();
	expect(respond).not.toHaveBeenCalled();
});

it("requires confirmation after a consequential right swipe or keyboard approval", async () => {
	const respond = vi
		.spyOn(globalThis, "fetch")
		.mockRejectedValue(new Error("Unexpected network in practice"));
	await mount();
	await click("Try examples");
	await key("y");
	expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();
	expect(host.textContent).not.toContain("1 practice choices");
	expect(respond).not.toHaveBeenCalled();
});

it("does not announce All clear while decision history is loading", async () => {
	vi.spyOn(globalThis, "fetch").mockImplementation(() => new Promise(() => {}));
	await mount();
	await act(async () =>
		host
			.querySelector<HTMLButtonElement>('[aria-label="Decision context"]')!
			.click(),
	);
	client.removeQueries({
		queryKey: osQuery.workInteractions.listInbox.queryOptions({
			input: {
				projectId: undefined,
				limit: 50,
				states: ["resolved", "cancelled", "expired"],
			},
		}).queryKey,
		exact: true,
	});
	await click("Decision history");
	expect(host.querySelector(".fd-closure")).toBeNull();
	expect(
		client.getQueryState(
			osQuery.workInteractions.listInbox.queryOptions({
				input: {
					projectId: undefined,
					limit: 50,
					states: ["resolved", "cancelled", "expired"],
				},
			}).queryKey,
		)?.status,
	).toBe("pending");
});

it("shows the day streak on the All clear screen", async () => {
	const decision = (id: string, daysAgo: number): LearningInteractionEvent => {
		const at = new Date();
		at.setUTCDate(at.getUTCDate() - daysAgo);
		return {
			id,
			organizationId: "fictional-acme",
			actorType: "user",
			actorId: "fictional-acme-user",
			tediId: null,
			clientEventId: `test:${id}`,
			signalClass: "quality",
			eventKind: "accepted",
			scopeKind: "personal",
			scopeId: "fictional-acme-user",
			issueKey: null,
			surface: "decision_deck_action",
			targetType: "decision",
			targetId: id,
			threadId: null,
			runId: null,
			metadata: { decisionChoice: "approve" },
			occurredAt: at.toISOString(),
			createdAt: at.toISOString(),
		};
	};
	await mount({
		events: [decision("e1", 0), decision("e2", 1)],
	});
	// The visit receipt invalidates learning reads; the closure must survive
	// the refetch, not only the first render.
	await vi.waitFor(() =>
		expect(writes.record).toHaveBeenCalledWith(
			expect.objectContaining({ surface: "decision_deck_visit" }),
		),
	);
	await act(async () => {
		await client.refetchQueries({ queryKey: osQuery.learningFeedback.key() });
	});
	await vi.waitFor(() =>
		expect(host.querySelector(".fd-closure")).not.toBeNull(),
	);
	const closure = host.querySelector(".fd-closure")!;
	expect(closure.textContent).toContain("All clear");
	expect(closure.textContent).toContain("1 decided today");
	expect(closure.querySelector(".fd-streak")?.textContent).toBe("2 day streak");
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

it("states what yes does and keeps the outbound draft whole under Context", async () => {
	vi.spyOn(globalThis, "fetch").mockRejectedValue(
		new Error("No live requests in the fixture"),
	);
	const row = linkedRow(
		"11111111-1111-4111-8111-111111111111",
		"Review supplier reply",
	);
	const draft =
		"Hello Morgan,\n\nThe revised date is Friday. No discount has been promised.";
	const decision = structuredClone(DECISION_DECK_EXAMPLES[0]!);
	decision.preview = { body: draft };
	decision.options[0]!.effect = {
		kind: "publish_support",
		ticketId: "00000000-0000-4000-8000-000000000001",
		expectedVersion: 2,
	};
	row.request.metadata = {
		decisionDeck: decision,
		cardPresentation: {
			version: 2,
			title: "Send the revised date?",
			body: "A short generated summary.",
			recommendation: "Review the source reply.",
		},
	};
	await mount({ rows: [row] });
	expect(host.textContent).toContain("Send the revised date?");
	expect(host.querySelector('[data-context-item="source"]')).toBeNull();
	await act(async () =>
		(
			Array.from(host.querySelectorAll("button")).find(
				(button) => button.textContent === "Context",
			) as HTMLButtonElement
		).click(),
	);
	expect(document.body.textContent).toContain(
		"The revised date is Friday. No discount has been promised.",
	);
	expect(host.querySelector(".fd-proposal-more")).toBeNull();
});

it.each(["owner chore", "cleanup replacement"])(
	"keeps a %s available beyond the daily budget alongside new decisions",
	async (scenario) => {
		vi.spyOn(globalThis, "fetch").mockRejectedValue(
			new Error("No live requests in the fixture"),
		);
		const first = linkedRow(
			"11111111-1111-4111-8111-111111111111",
			"First fictional supplier",
		);
		const target = linkedRow(
			"33333333-3333-4333-8333-333333333333",
			"Linked fictional supplier",
		);
		target.request.metadata = {
			...target.request.metadata,
			...(scenario === "owner chore"
				? {
						needsOwner: true,
						ownerSteps: ["Open account settings", "Review the old access"],
					}
				: { replacesRequestId: "55555555-5555-4555-8555-555555555555" }),
		};
		globalThis.history.replaceState(null, "", `#card=${target.request.id}`);
		await mount({ rows: [first, target], budget: 1 });
		expect(host.textContent).toContain(`Live request ${target.request.id}`);
		expect(host.textContent).not.toContain(`Live request ${first.request.id}`);
		expect(host.textContent).toContain("2 of 2");
		await click("Skip linked preview");
		expect(globalThis.location.hash).toBe("");
		expect(host.textContent).toContain(`Live request ${first.request.id}`);
		await click("Skip linked preview");
		expect(host.textContent).toContain(`Live request ${target.request.id}`);
		expect(
			Object.keys(sessionStorage).some((key) =>
				key.startsWith("decision-deck:"),
			),
		).toBe(false);
	},
);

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

it("keeps critical and valuable cards available without browser batch state", async () => {
	vi.spyOn(globalThis, "fetch").mockRejectedValue(
		new Error("No live requests in the fixture"),
	);
	const critical = linkedRow(
		"11111111-1111-4111-8111-111111111111",
		"Allow the fictional message",
	);
	critical.request.metadata = {
		approvalOperation: "gmail.send",
		approvalTarget: "fictional-recipient",
	};
	const valuable = linkedRow(
		"33333333-3333-4333-8333-333333333333",
		"Review the fictional partnership",
	);
	await mount({ rows: [critical, valuable], budget: 1 });
	expect(host.textContent).toContain("1 of 2");
	expect(host.textContent).toContain(`Live request ${critical.request.id}`);
	await click("Skip linked preview");
	expect(host.textContent).toContain(`Live request ${valuable.request.id}`);
	expect(
		Object.keys(sessionStorage).some((key) => key.startsWith("decision-deck:")),
	).toBe(false);
});

it("browses every waiting card and opens one without a verdict or skip", async () => {
	vi.spyOn(globalThis, "fetch").mockRejectedValue(
		new Error("No live requests in the fixture"),
	);
	const first = linkedRow(
		"11111111-1111-4111-8111-111111111111",
		"First fictional supplier",
	);
	const second = linkedRow(
		"33333333-3333-4333-8333-333333333333",
		"Second fictional supplier",
	);
	await mount({ rows: [first, second] });
	await click("Everything waiting");
	const list = host.querySelector("[data-deck-waiting]")!;
	expect(list).not.toBeNull();
	expect(list.textContent).toContain("First fictional supplier");
	expect(list.textContent).toContain("Second fictional supplier");
	expect(list.textContent).toContain("Decision capture");
	await act(async () =>
		[...list.querySelectorAll("button")]
			.find((node) => node.textContent?.includes("Second fictional supplier"))!
			.click(),
	);
	expect(host.textContent).toContain(`Live request ${second.request.id}`);
	expect(host.querySelector("[data-deck-waiting]")).toBeNull();
	await click("Everything waiting");
	expect(host.querySelector("[data-deck-waiting]")).not.toBeNull();
	expect(
		writes.record.mock.calls.filter(([input]) => {
			const event = input as {
				surface?: string;
				metadata?: { decisionChoice?: string };
			};
			return (
				event.surface === "decision_deck" ||
				event.metadata?.decisionChoice === "skip"
			);
		}),
	).toHaveLength(0);
});

it("pages with Previous, Next and the arrow keys without answering, skipping or learning", async () => {
	const fetch = vi
		.spyOn(globalThis, "fetch")
		.mockRejectedValue(new Error("No live requests in the fixture"));
	const rows = [
		linkedRow(
			"11111111-1111-4111-8111-111111111111",
			"First fictional supplier",
		),
		linkedRow(
			"33333333-3333-4333-8333-333333333333",
			"Second fictional supplier",
		),
		linkedRow(
			"44444444-4444-4444-8444-444444444444",
			"Third fictional supplier",
		),
	];
	await mount({ rows });
	const arrow = (key: "ArrowRight" | "ArrowLeft") =>
		act(async () => {
			document.body.dispatchEvent(
				new KeyboardEvent("keydown", { key, bubbles: true }),
			);
		});
	const showing = (index: number) => {
		expect(host.textContent).toContain(`${index + 1} of 3`);
		expect(host.textContent).toContain(
			`Live request ${rows[index]!.request.id}`,
		);
	};
	showing(0);
	expect(
		host.querySelector("[data-deck-paging]")?.getAttribute("aria-label"),
	).toBe("Move between cards");
	await click("Next");
	showing(1);
	await arrow("ArrowRight");
	showing(2);
	await arrow("ArrowRight");
	showing(0);
	await arrow("ArrowLeft");
	showing(2);
	await click("Previous");
	showing(1);
	expect(
		writes.record.mock.calls.filter(([input]) => {
			const event = input as {
				surface?: string;
				metadata?: { decisionChoice?: string };
			};
			return (
				event.surface === "decision_deck" ||
				event.metadata?.decisionChoice === "skip"
			);
		}),
	).toHaveLength(0);
	expect(
		fetch.mock.calls.filter(([url]) => String(url).includes("respond")),
	).toHaveLength(0);
});

it("resolves the selected project even when it is outside the first project-list page", async () => {
	const row = linkedRow(
		"11111111-1111-4111-8111-111111111111",
		"Review the fictional proposal",
	);
	const project = {
		id: "55555555-5555-4555-8555-555555555555",
		name: "Partner research",
	};
	row.request.projectId = project.id;
	await mount({ rows: [row], project });
	expect(host.textContent).toContain("Partner research");
	expect(host.textContent).not.toContain("Project unavailable");
});

it("omits a missing or inaccessible project instead of labelling the card unavailable", async () => {
	vi.spyOn(globalThis, "fetch").mockRejectedValue(
		new Error("Project inaccessible"),
	);
	const row = linkedRow(
		"11111111-1111-4111-8111-111111111111",
		"Review the fictional proposal",
	);
	row.request.projectId = "55555555-5555-4555-8555-555555555555";
	await mount({ rows: [row] });
	expect(host.textContent).toContain(`Live request ${row.request.id}`);
	expect(host.textContent).not.toContain("Project unavailable");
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
	await act(async () => reject(new Error("Temporary save failure")));
	expect(host.textContent).toContain(`Live request ${first.request.id}`);
	expect(
		host.querySelector<HTMLTextAreaElement>('[aria-label="Fictional draft"]')
			?.value,
	).toBe("Keep my supplier changes");
	expect(toast.error).toHaveBeenCalledWith("Temporary save failure");
});

it("keeps an owner question on the Deck and counts it once in the badge and Feed", async () => {
	const row = linkedRow(
		"11111111-1111-4111-8111-111111111111",
		"Which fictional supplier?",
	);
	row.request.metadata = {};
	writes.routings.mockClear();
	await mount({ rows: [row] });
	function Counts() {
		const config = DecisionDeckConfigSchema.parse({ version: 1 });
		const badge = useDeckCount(config, "all");
		const feed = useDecisionInbox(config, "all");
		const deck = useDecisionInbox(config);
		return (
			<output>
				{badge.count}:{feed.requests.length}:{deck.requests.length}
			</output>
		);
	}
	await act(async () =>
		root.render(
			<QueryClientProvider client={client}>
				<Counts />
			</QueryClientProvider>,
		),
	);
	// A question asked of a person always routes to the Deck (ad1e502a9).
	expect(host.querySelector("output")?.textContent).toBe("1:1:1");
	expect(
		writes.routings.mock.calls.flatMap(([input]) =>
			input.routes.filter((route) => route.id === row.request.id),
		),
	).toHaveLength(1);
});

it("renders the stored summary from list data before the card read returns", async () => {
	vi.spyOn(globalThis, "fetch").mockRejectedValue(
		new Error("No live requests in the fixture"),
	);
	const row = linkedRow(
		"11111111-1111-4111-8111-111111111111",
		"Review 07 — supplier reply",
	);
	row.request.metadata = {
		...row.request.metadata,
		cardPresentation: {
			version: 2,
			title: "Send the supplier the signed quote?",
			context: "The supplier asked for it before Friday.",
			body: "Sends the quote to the supplier.",
			recommendation: "Yes — the price matches the order.",
		},
	};
	writes.getCard.mockReturnValue(new Promise(() => {}));
	await mount({ rows: [row] });
	expect(host.querySelector("[data-face-title]")?.textContent).toBe(
		"Send the supplier the signed quote?",
	);
	expect(writes.getCard).not.toHaveBeenCalledWith(
		expect.objectContaining({ retrySummary: true }),
	);
});

it("leads with the overdue ask and states it on one quiet meta line", async () => {
	vi.spyOn(globalThis, "fetch").mockRejectedValue(
		new Error("No live requests in the fixture"),
	);
	const question = linkedRow(
		"11111111-1111-4111-8111-111111111111",
		"Fictional question",
	);
	const overdue = linkedRow(
		"33333333-3333-4333-8333-333333333333",
		"Overdue fictional question",
	);
	overdue.request.dueAt = "2026-10-01T09:00:00.000Z";
	const draft = linkedRow(
		"44444444-4444-4444-8444-444444444444",
		"Fictional reply to send",
	);
	draft.request.metadata = {
		schema: "tedix.outbound.v1",
		outboundStatus: "waiting_on_you",
	};
	await mount({ rows: [question, overdue, draft] });
	expect(host.textContent).toContain(`Live request ${overdue.request.id}`);
	const strip = host.querySelector("[data-deck-ask]")!;
	expect(strip.getAttribute("data-deck-ask")).toBe("answer");
	expect(strip.textContent).toMatch(/^Overdue since Oct 1, \d/);
	// The stale-draft group lives in the Kind filter, not on the Deck's meta line.
	expect(host.textContent).not.toContain("drafted, not sent");
});

it("recovers a transient face read without answering or changing cards", async () => {
	const row = linkedRow(
		"11111111-1111-4111-8111-111111111111",
		"Review the supplier date?",
	);
	const presentation = {
		version: 2,
		title: "Use the revised supplier date?",
		context: "The supplier proposes Friday.",
		body: "Records your preferred delivery date; sends nothing.",
		recommendation: "Friday leaves time for review.",
	};
	writes.getCard
		.mockReset()
		.mockRejectedValueOnce({
			code: "SERVICE_UNAVAILABLE",
			message: "Database temporarily unavailable; retry shortly",
		})
		.mockResolvedValue({
			id: row.request.id,
			kind: "decision",
			label: presentation.title,
			presentation,
			faceText: presentation.body,
			project: "",
			urgency: "later",
			source: "/work",
			requestedAt: row.request.requestedAt,
			dueAt: null,
			score: 0,
			interaction: row,
		});
	const options = osQuery.attention.getDeckCard.queryOptions({
		input: { cardId: row.request.id, projectId: undefined, limit: 100 },
	});
	await mount({ rows: [row], uncachedFace: true });
	await vi.waitFor(
		async () => {
			await act(async () => {});
			expect(client.getQueryData(options.queryKey)).toMatchObject({
				presentation,
			});
		},
		{ timeout: 5000 },
	);
	expect(writes.getCard).toHaveBeenCalledTimes(2);
	expect(host.textContent).toContain("1 of 1");
	expect(host.textContent).not.toContain("Summary unavailable");
	expect(host.textContent).toContain(`Live request ${row.request.id}`);
	expect(writes.save).not.toHaveBeenCalled();
});

it("stops reading a face after a hard error instead of retrying it", async () => {
	vi.useFakeTimers();
	const row = linkedRow(
		"11111111-1111-4111-8111-111111111111",
		"Review the supplier date?",
	);
	writes.getCard
		.mockReset()
		.mockRejectedValue({ code: "NOT_FOUND", message: "Card not found" });
	await mount({ rows: [row], uncachedFace: true });
	await act(async () => {
		await vi.advanceTimersByTimeAsync(0);
	});
	expect(writes.getCard).toHaveBeenCalledTimes(1);
	// A transient failure would retry within 2 s; a hard error never does.
	await act(async () => {
		await vi.advanceTimersByTimeAsync(2_500);
	});
	expect(writes.getCard).toHaveBeenCalledTimes(1);
	expect(writes.save).not.toHaveBeenCalled();
});

it("keeps a failed-then-successful first read quiet and counts only the full set", async () => {
	vi.spyOn(globalThis, "fetch").mockImplementation(() => new Promise(() => {}));
	const row = linkedRow(
		"11111111-1111-4111-8111-111111111111",
		"Review the supplier date?",
	);
	await mount({ rows: [row] });
	const approvals = client.getQueryCache().find(
		osQuery.workApprovals.listInbox.queryOptions({
			input: { projectId: undefined, limit: 50, statuses: ["pending"] },
		}),
	)!;
	const loaded = { ...approvals.state };
	const settle = async (state: Partial<typeof loaded>) =>
		act(async () => {
			approvals.setState(state);
			await new Promise((resolve) => setTimeout(resolve, 20));
		});
	// First attempt failed; TanStack is waiting to retry it.
	await settle({
		data: undefined,
		dataUpdatedAt: 0,
		status: "pending",
		fetchStatus: "fetching",
		fetchFailureCount: 1,
		fetchFailureReason: Object.assign(
			new Error("Database temporarily unavailable; retry shortly"),
			{ code: "SERVICE_UNAVAILABLE" },
		),
	});
	expect(host.textContent).toContain(`Live request ${row.request.id}`);
	expect(host.textContent).not.toContain("couldn't load");
	expect(host.textContent).toContain("Counting cards…");
	expect(host.textContent).not.toContain("1 of 1");
	const learningHistory = client.getQueryCache().find(
		osQuery.learningFeedback.listInteractions.queryOptions({
			input: { scopeKind: "personal", limit: 200 },
		}),
	)!;
	// The count can publish as soon as approvals recover, even while history loads.
	await act(async () => {
		learningHistory.setState({
			data: undefined,
			status: "pending",
			fetchStatus: "fetching",
		});
	});
	await settle(loaded);
	expect(host.textContent).not.toContain("couldn't load");
	expect(host.textContent).not.toContain("Counting cards…");
	expect(host.textContent).toContain("1 of 1");
});

it("keeps phone Next button mounted and focused across Next and Previous", async () => {
	const first = linkedRow(
		"11111111-1111-4111-8111-111111111111",
		"Which rollout window should we use?",
	);
	const second = linkedRow(
		"22222222-2222-4222-8222-222222222222",
		"Confirm the staging retention period?",
	);
	await mount({ rows: [first, second] });

	const phoneNext = host.querySelector<HTMLButtonElement>(
		'.fd-deck-phone-paging button[aria-label="Next"]',
	)!;
	expect(phoneNext).toBeTruthy();
	phoneNext.focus();
	await act(async () => {
		phoneNext.click();
	});
	expect(host.textContent).toContain("2 of 2");
	expect(document.activeElement).toBe(phoneNext);

	const phonePrevious = host.querySelector<HTMLButtonElement>(
		'.fd-deck-phone-paging button[aria-label="Previous"]',
	)!;
	phonePrevious.focus();
	await act(async () => {
		phonePrevious.click();
	});
	expect(host.textContent).toContain("1 of 2");
	expect(document.activeElement).toBe(phonePrevious);
	expect(writes.save).not.toHaveBeenCalled();
});

it("keeps focus on a shortcut button focused before its tooltip attaches", async () => {
	// A slow device can focus Next before the deferred tooltip replaces it.
	function FocusOnFirstPaint() {
		useLayoutEffect(() => host.querySelector("button")!.focus(), []);
		return null;
	}
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(async () =>
		root.render(
			<>
				<ShortcutTooltip label="Next card" shortcut="→">
					<button type="button">Next</button>
				</ShortcutTooltip>
				<FocusOnFirstPaint />
			</>,
		),
	);
	expect(document.activeElement).toBe(host.querySelector("button"));
});
