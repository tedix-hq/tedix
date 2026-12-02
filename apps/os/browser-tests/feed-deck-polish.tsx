import { DecisionFilterChip } from "../src/components/decision-context-rail";
import { useState, type ReactNode } from "react";
import { WorkToolbarTargetContext } from "../src/components/deck-presentation-context";
import { OsTopbarActionsTargetContext } from "../src/components/os-topbar-actions-context";
import { WorkActorDirectoryContext } from "../src/components/work-actor-avatar";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRoot } from "react-dom/client";
import {
	Dialog,
	DialogTrigger,
	DialogContent,
	DialogTitle,
	DialogDescription,
} from "../src/components/kumo/dialog";
import { DecisionDeckConfigSchema } from "@tedix/api-contract/schemas/os-decision-deck";
import { DeckCardSchema } from "@tedix/api-contract/schemas/attention";
import { OsGadgetManifestSchema } from "@tedix/api-contract/schemas/os-workspaces";
import { canonicalizeOutputContent } from "@tedix/api-contract/utils/os-output-content";
import { WorkspaceAppRenderer } from "../src/components/workspace-app-renderer";
import { WorkDecisionCard } from "../src/components/work-decision-card";
import { ActivityFeedApp } from "../src/components/activity-feed-app";
import {
	firstDecisionPageOptions,
	osQuery,
	pendingApprovalsQueryOptions,
	projectListQueryOptions,
	userProfileQueryOptions,
	userPreferencesQueryOptions,
	workAgentSessionsQueryOptions,
	workInteractionDetailQueryOptions,
} from "../src/lib/os-query-options";
import { DECISION_DECK_EXAMPLES } from "../dev/decision-deck-fixture";
import "../src/styles.css";
import { ActivityFeedConfigSchema } from "@tedix/api-contract/schemas/os-activity-feed";
import { DEFAULT_OS_USER_PREFERENCES } from "@tedix/api-contract/schemas/user-settings";
import { DEFAULT_ORGANIZATION_OS_THEME } from "@tedix/api-contract/schemas/os-theme";
import { learnDecisions } from "@tedix/api-contract/utils/decision-learning";
import { organizationThemeVariables } from "../src/lib/organization-theme";
import {
	focusDay,
	FOCUS_HISTORY_SURFACES,
} from "@tedix/api-contract/utils/focus-feed";

const params = new URLSearchParams(location.search);
const dark = params.get("theme") === "dark";
document.documentElement.dataset.mode = dark ? "dark" : "light";
const palette = { ...DEFAULT_ORGANIZATION_OS_THEME[dark ? "dark" : "light"] };
if (params.get("palette") === "blue")
	palette.accent = dark ? "#60a5fa" : "#2563eb";
for (const [key, value] of Object.entries(
	organizationThemeVariables(palette, DEFAULT_ORGANIZATION_OS_THEME),
))
	document.documentElement.style.setProperty(key, value);

const client = new QueryClient({
	defaultOptions: {
		queries: {
			enabled: false,
			staleTime: Infinity,
			retry: false,
			refetchOnWindowFocus: false,
			refetchOnReconnect: false,
		},
	},
});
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
for (const state of ["open", "resolved"] as const)
	client.setQueryData(
		osQuery.workInteractions.listInbox.queryOptions({
			input: { projectId: undefined, limit: 50, states: [state] },
		}).queryKey,
		{ data: [], hasMore: false },
	);
client.setQueryData(firstDecisionPageOptions().queryKey, {
	data: [],
	hasMore: false,
	nextCursor: null,
	observedAt: new Date().toISOString(),
});
client.setQueryData(pendingApprovalsQueryOptions().queryKey, {
	data: [],
	pagination: { limit: 50, offset: 0, total: 0, hasMore: false },
});
client.setQueryData(
	osQuery.workApprovals.listInbox.queryOptions({
		input: { projectId: undefined, limit: 50, statuses: ["pending"] },
	}).queryKey,
	{
		data: [],
		hasMore: false,
		nextCursor: null,
		observedAt: new Date().toISOString(),
	},
);
client.setQueryData(workAgentSessionsQueryOptions().queryKey, { sessions: [] });
client.setQueryData(projectListQueryOptions(100).queryKey, { data: [] });
client.setQueryData(userProfileQueryOptions().queryKey, {
	id: "fictional-person",
});
client.setQueryData(
	osQuery.learningFeedback.listInteractions.queryOptions({
		input: { scopeKind: "personal", limit: 200 },
	}).queryKey,
	{ events: [] },
);
client.setQueryData(
	osQuery.learningFeedback.listInteractions.queryOptions({
		input: {
			scopeKind: "personal",
			limit: 200,
			surfaces: FOCUS_HISTORY_SURFACES,
		},
	}).queryKey,
	{ events: [] },
);
const projectId = "11111111-1111-4111-8111-111111111111";
const input = { projectId, limit: 20, cursor: undefined };
const today = new Date();
// Activity groups by UTC day; spacing the fixture's events an hour apart would
// split them across midnight for most of the day, so keep all 17 inside today.
const step = Math.min(
	3600000,
	Math.floor(
		(today.getTime() -
			Date.UTC(
				today.getUTCFullYear(),
				today.getUTCMonth(),
				today.getUTCDate(),
			)) /
			20,
	),
);
client.setQueryData(
	osQuery.learningFeedback.model.queryOptions({ input: {} }).queryKey,
	learnDecisions({
		organizationId: "fictional-pine",
		personId: "fictional-person",
		events: [],
		now: today,
	}),
);
const event = (id: number, title: string, body: string, small = false) => ({
	id: `event-${id}`,
	workItemId: `11111111-1111-4111-8111-${String(id).padStart(12, "0")}`,
	workItemTitle: title,
	body,
	eventType: small ? "work.created" : "work.completed",
	workItemDisposition: "completed",
	agentHarness: "codex",
	authorType: "external_agent",
	authorId: "codex",
	createdAt: new Date(today.getTime() - id * step).toISOString(),
});
const options = {
	initialPageParam: undefined,
	getNextPageParam: () => undefined,
};
client.setQueryData(
	osQuery.workItems.listActivity.infiniteOptions({
		input: () => input,
		...options,
	}).queryKey,
	{
		pages: [
			{
				events: [
					event(
						1,
						"Office fix",
						"Codex shipped the Office fix — ready to verify.",
					),
					event(2, "Release notes", "Cedar finished the release notes."),
					event(5, "Supplier review", "Morgan added the inspection notes."),
					...Array.from({ length: 12 }, (_, i) =>
						event(
							i + 6,
							"Project update",
							"A smaller update was recorded.",
							true,
						),
					),
				],
				nextCursor: null,
			},
		],
		pageParams: [undefined],
	},
);
client.setQueryData(
	osQuery.workItems.listAttemptProjection.infiniteOptions({
		input: () => ({
			...input,
			outcomes: [
				"succeeded",
				"landed_unverified",
				"failed",
				"rejected",
				"expired",
				"cancelled",
			],
		}),
		...options,
	}).queryKey,
	{
		pages: [
			{
				data: [
					[
						"Office fix: final desktop and phone verification, screenshots and release notes",
						"The Office fix is ready to verify.",
					],
					["Release notes", "The release notes are ready to read."],
				].map(([title, summary], index) => ({
					attempt: {
						id: `fictional-receipt-${index}`,
						orgId: projectId,
						workItemId: projectId,
						executorType: "external_agent",
						executorId: "codex",
						executorSessionId: null,
						externalSessionKey:
							index === 0 ? "codex:fictional" : "claude-code:fictional",
						runtimeState: "finished",
						outcome: "succeeded",
						runId: null,
						admissionId: null,
						attemptNumber: 1,
						startedAt: today.toISOString(),
						heartbeatAt: today.toISOString(),
						expiresAt: null,
						finishedAt: new Date(today.getTime() - index * step).toISOString(),
						summary,
						metadata: {
							feedSentence: summary,
							agentHarness: index === 0 ? "codex" : "claude-code",
						},
					},
					workItem: {
						id:
							index === 0 ? projectId : "22222222-2222-4222-8222-222222222222",
						title,
						disposition: "completed",
						workKind: "coding",
						riskLevel: "low",
						priority: "normal",
						projectId,
						accountableOwnerType: null,
						accountableOwnerId: null,
					},
				})),
				nextCursor: null,
			},
		],
		pageParams: [undefined],
	},
);
// `surface=feed&stalled` opens Stalled work: one tedi paused three times on the
// same Work Item, another Work Item failed twice, and a third paused once.
const stalledWorkItemId = "33333333-3333-4333-8333-333333333333";
if (params.has("stalled")) {
	const stalledAttempt = (
		index: number,
		outcome: "expired" | "failed",
		workItemId: string,
		title: string,
		summary: string | null,
	) => ({
		attempt: {
			id: `fictional-stalled-${index}`,
			orgId: projectId,
			workItemId,
			executorType: "tedi",
			executorId: "88888888-8888-4888-8888-888888888888",
			executorSessionId: null,
			externalSessionKey: null,
			runtimeState: "finished",
			outcome,
			runId: null,
			admissionId: null,
			attemptNumber: index + 1,
			startedAt: today.toISOString(),
			heartbeatAt: today.toISOString(),
			expiresAt: null,
			finishedAt: new Date(today.getTime() - index * 86_400_000).toISOString(),
			summary,
			metadata: {},
		},
		workItem: {
			id: workItemId,
			title,
			disposition: "accepted",
			workKind: "other",
			riskLevel: "low",
			priority: "normal",
			projectId,
			accountableOwnerType: null,
			accountableOwnerId: null,
		},
	});
	client.setQueryData(
		osQuery.workItems.listAttemptProjection.infiniteOptions({
			input: () => ({
				...input,
				outcomes: [
					"succeeded",
					"landed_unverified",
					"failed",
					"rejected",
					"expired",
					"cancelled",
				],
			}),
			...options,
		}).queryKey,
		{
			pages: [
				{
					data: [
						...[0, 1, 2].map((index) =>
							stalledAttempt(
								index,
								"expired",
								stalledWorkItemId,
								"Workspace file",
								null,
							),
						),
						...[3, 4].map((index) =>
							stalledAttempt(
								index,
								"failed",
								"44444444-4444-4444-8444-444444444444",
								"March ledger",
								"The bank export was empty, so nothing could be matched.",
							),
						),
						stalledAttempt(
							5,
							"expired",
							"55555555-5555-4555-8555-555555555555",
							"Supplier review",
							null,
						),
					],
					nextCursor: null,
				},
			],
			pageParams: [undefined],
		},
	);
}
client.setQueryData(
	osQuery.workInteractions.listInbox.infiniteOptions({
		input: () => input,
		...options,
	}).queryKey,
	{ pages: [{ data: [], nextCursor: null }], pageParams: [undefined] },
);
client.setQueryData(
	osQuery.workApprovals.listInbox.infiniteOptions({
		input: () => input,
		...options,
	}).queryKey,
	{ pages: [{ data: [], nextCursor: null }], pageParams: [undefined] },
);
client.setQueryData(userPreferencesQueryOptions().queryKey, {
	preferences: {
		...DEFAULT_OS_USER_PREFERENCES,
		accessibility: {
			...DEFAULT_OS_USER_PREFERENCES.accessibility,
			motion: params.get("motion") === "reduced" ? "reduced" : "system",
		},
		activityFeed: {
			projectIds: [],
			mutedClasses: [],
			preferredClasses: [],
			lastSeenAt: null,
			budgetDay: focusDay(today.toISOString(), "UTC"),
			shownIds: [
				"attempt:fictional-receipt-0",
				"attempt:fictional-receipt-1",
				"work:event-1",
			],
		},
	},
	revision: 0,
});
client.setQueryData(
	osQuery.learningFeedback.listInteractions.queryOptions({
		input: { scopeKind: "personal", eventKind: "edited", limit: 100 },
	}).queryKey,
	{ events: [] },
);
if (["approval", "question"].includes(params.get("surface") ?? "")) {
	client.setQueryData(userProfileQueryOptions().queryKey, {
		id: "fictional-approval-reviewer",
	});
	const request = {
		id: projectId,
		orgId: projectId,
		workItemId: null,
		caseId: null,
		projectId: null,
		kind: "question" as const,
		subject:
			params.get("surface") === "question"
				? "Which delivery date should we offer?"
				: "Approve fictional test login",
		prompt:
			params.get("surface") === "question"
				? "We will use your date in the draft reply. Friday leaves time to check the order before dispatch."
				: "Approve tests_write.GenerateMagicLinkForTestUser for viewer@example.com? Prepared args: target=viewer@example.com. This returns a non-delivered test-only link.",
		requestedFromType: "user" as const,
		requestedFromId: "fictional-person",
		creatorType: "external_agent" as const,
		creatorId: "codex",
		creatorSessionId: null,
		state: "open" as const,
		requestedAt: new Date().toISOString(),
		// `overdue` seeds an elapsed deadline and an aged, unsent message draft.
		dueAt: params.has("overdue")
			? new Date(Date.now() - 26 * 3_600_000).toISOString()
			: null,
		expiresAt: null,
		resolvedAt: null,
		version: 1,
		metadata: {
			...(params.get("surface") === "question"
				? { decisionClass: "opportunity.customer_delivery" }
				: { approvalOperation: "tests_write.GenerateMagicLinkForTestUser" }),
			approvalTarget: "viewer@example.com",
			cardPresentation: {
				version: 1,
				title:
					params.get("surface") === "question"
						? "Which delivery date should we offer?"
						: "Approve fictional test login",
				body:
					params.get("surface") === "question"
						? "We will use your date in the draft reply to the supplier."
						: "Let Codex check the reported fix with a fictional test account. The test link stays with the agent; no email is sent.",
				recommendation:
					params.get("surface") === "question"
						? "Friday leaves time to check the order before dispatch."
						: "Approve because the test account and operation are specified.",
			},
		},
	};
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
			data: [
				{
					request,
					effectiveState: "open",
					canRespond: true,
					canCancel: false,
					workItem: null,
					responseCount: 0,
					askedBy: "Codex session",
				},
				...(params.has("overdue")
					? [
							{
								request: {
									...request,
									id: "00000000-0000-4000-8000-0000000000d1",
									subject: "Reply to Dana about the revised delivery date",
									requestedAt: new Date(
										Date.now() - 30 * 3_600_000,
									).toISOString(),
									dueAt: null,
									metadata: {
										schema: "tedix.outbound.v1",
										outboundStatus: "waiting_on_you",
									},
								},
								effectiveState: "open",
								canRespond: true,
								canCancel: false,
								workItem: null,
								responseCount: 0,
								askedBy: "Codex session",
							},
						]
					: []),
			],
			hasMore: false,
			nextCursor: null,
			observedAt: new Date().toISOString(),
		},
	);
	client.setQueryData(workInteractionDetailQueryOptions(projectId).queryKey, {
		request,
		effectiveState: "open",
		canRespond: true,
		canCancel: false,
		responses: { data: [], hasMore: false, nextCursor: null },
	});
	client.setQueryData(
		osQuery.attention.getDeckCard.queryOptions({
			input: { cardId: request.id, projectId: undefined, limit: 100 },
		}).queryKey,
		DeckCardSchema.parse({
			id: request.id,
			kind: "question",
			label: request.subject,
			project: "Unfiled",
			urgency: "later",
			source: "/work",
			score: 0,
			requestedAt: request.requestedAt,
			dueAt: request.dueAt,
			decision: null,
			interaction: {
				request,
				effectiveState: "open",
				canRespond: true,
				canCancel: false,
				workItem: null,
				responseCount: 0,
				askedBy: "Codex session",
			},
			// `face=pending` seeds no short summary (skeleton, then the original
			// request after the wait); `face=unavailable` is a failed writer.
			...(params.get("face") === "unavailable"
				? {
						faceText: "Summary unavailable. Open Details to review the source.",
					}
				: {}),
			presentation: params.has("face")
				? null
				: {
						version: 2,
						title:
							params.get("surface") === "question"
								? request.subject
								: "Approve fictional test login?",
						context:
							params.get("surface") === "question"
								? "Your supplier needs a delivery date."
								: "The reported fix needs a check with a test account.",
						body:
							params.get("surface") === "question"
								? "Saves your date for the draft reply; sends nothing."
								: "Checks the fix with the test account; sends no email.",
						recommendation:
							params.get("surface") === "question"
								? "Friday leaves time to check the order before dispatch."
								: "Recommend yes because the test account and operation are specified.",
					},
		}),
	);
}

if (params.has("retry")) {
	const inboxKey = firstDecisionPageOptions().queryKey;
	const known = client.getQueryData(inboxKey);
	const approvalKey = osQuery.workInteractions.listInbox.queryOptions({
		input: {
			projectId: undefined,
			limit: 50,
			states: ["open"],
			decisionKind: "approval",
		},
	}).queryKey;
	const approval = client.getQueryData(approvalKey);
	const cursor = { at: today.toISOString(), id: projectId };
	client.setQueryData(inboxKey, {
		...known,
		data: [...(known?.data ?? []), ...(approval?.data ?? [])],
		hasMore: true,
		nextCursor: cursor,
		observedAt: today.toISOString(),
	});
	client.removeQueries({
		queryKey: osQuery.workInteractions.listInbox.infiniteOptions({
			input: (cursor: { at: string; id: string } | undefined) => ({
				projectId: undefined,
				limit: 50,
				states: ["open"],
				cursor,
			}),
			initialPageParam: cursor,
			getNextPageParam: (page) => page.nextCursor ?? undefined,
		}).queryKey,
		exact: true,
	});
	client.removeQueries({
		queryKey: approvalKey,
		exact: true,
	});
}

// `surface=feed&face=<pending|stale|unavailable>` seeds one open decision whose
// short summary is still being written (fresh), stuck for hours (stale) or failed.
const feedFace = params.get("surface") === "feed" ? params.get("face") : null;
const feedRequestId = "44444444-4444-4444-8444-444444444444";
if (feedFace) {
	const requestedAt = new Date(
		today.getTime() - (feedFace === "stale" ? 6 * 3600000 : 30000),
	).toISOString();
	const row = {
		request: {
			id: feedRequestId,
			orgId: projectId,
			workItemId: null,
			caseId: null,
			projectId: null,
			kind: "question" as const,
			subject: "Confirm who staffs the booth?",
			prompt:
				"Confirm who staffs the booth and send the guest list yourself for the Demo Day on 20 October. Booth setup must finish by 13:59 Berlin.",
			requestedFromType: "user" as const,
			requestedFromId: "fictional-person",
			creatorType: "tedi" as const,
			creatorId: "fictional-tedi",
			creatorSessionId: null,
			state: "open" as const,
			requestedAt,
			dueAt: null,
			expiresAt: null,
			resolvedAt: null,
			version: 1,
			metadata: { decisionClass: "event.booth" },
		},
		effectiveState: "open" as const,
		canRespond: true,
		canCancel: false,
		workItem: null,
		responseCount: 0,
		askedBy: "Robin",
	};
	client.setQueryData(firstDecisionPageOptions().queryKey, {
		data: [row],
		hasMore: false,
		nextCursor: null,
		observedAt: today.toISOString(),
	});
	client.setQueryData(
		osQuery.attention.getDeckCard.queryOptions({
			input: { cardId: feedRequestId, limit: 100 },
		}).queryKey,
		DeckCardSchema.parse({
			id: feedRequestId,
			kind: "question",
			label: row.request.subject,
			project: "Unfiled",
			urgency: "later",
			source: "/work",
			score: 0,
			requestedAt,
			dueAt: null,
			decision: null,
			interaction: row,
			presentation: null,
			...(feedFace === "unavailable"
				? {
						faceText: "Summary unavailable. Open Details to review the source.",
					}
				: {}),
		}),
	);
	const prefsKey = userPreferencesQueryOptions().queryKey;
	const prefs = client.getQueryData(prefsKey)!;
	client.setQueryData(prefsKey, {
		...prefs,
		preferences: {
			...prefs.preferences,
			activityFeed: {
				...prefs.preferences.activityFeed,
				shownIds: [
					...(prefs.preferences.activityFeed?.shownIds ?? []),
					`decision:${feedRequestId}`,
				],
			},
		},
	});
}
// `surface=feed&today=<saved|loading|empty>` adds the Today card in that state.
const todayMode = params.get("surface") === "feed" ? params.get("today") : null;
const todayOutputId = "55555555-5555-4555-8555-555555555555";
if (todayMode) {
	client.setQueryData(
		osQuery.attention.listDeckCards.queryOptions({ input: { limit: 100 } })
			.queryKey,
		{ cards: [], count: 3, complete: true, observedAt: today.toISOString() },
	);
	if (todayMode !== "loading")
		client.setQueryData<unknown>(
			osQuery.osWorkspaces.outputs.get.queryOptions({
				input: { outputId: todayOutputId },
			}).queryKey,
			{
				currentRevision:
					todayMode === "empty"
						? null
						: {
								id: "66666666-6666-4666-8666-666666666666",
								content: canonicalizeOutputContent({
									kind: "document",
									blocks: [
										{ type: "paragraph", text: "Fictional purpose." },
										{
											type: "paragraph",
											text: "Updated 20 October at 14:47. Refreshes every two hours.",
										},
										{ type: "paragraph", text: "2 projects quiet" },
										{
											type: "table",
											headers: [
												"Project",
												"Goal",
												"Progress",
												"Running",
												"Needs you",
												"Project link",
												"Receipts link",
												"Deck link",
											],
											rows: [
												[
													"External Agent Board",
													"Keep every agent's work visible.",
													"9 tasks finished, 5 documents updated.",
													"Codex is verifying the Office fix.",
													"1",
													`/work/projects/${projectId}`,
													"/work?view=feed",
													"/work?view=deck",
												],
												[
													"Pine Studio",
													"Ship the supplier review.",
													"2 tasks finished.",
													"Nothing running now.",
													"0",
													"/work/projects/22222222-2222-4222-8222-222222222222",
													"/work?view=feed",
													"/work?view=deck",
												],
											],
										},
									],
								}),
							},
			},
		);
}

if (params.has("resilience")) {
	const snapshots = client
		.getQueryCache()
		.getAll()
		.filter((query) =>
			JSON.stringify(query.queryKey).includes("workInteractions"),
		)
		.map((query) => ({ query, state: { ...query.state } }));
	const fail = () => {
		for (const { query } of snapshots) {
			if (params.get("resilience") === "empty")
				query.setState({ data: undefined });
			query.setState({
				status: "error",
				fetchStatus: "idle",
				fetchFailureCount: 4,
				error: {
					code: "SERVICE_UNAVAILABLE",
					data: { traceId: "11111111-1111-4111-8111-111111111111" },
				},
			});
		}
	};
	window.addEventListener("work-resilience:fail", fail);
	window.addEventListener("work-resilience:recover", () => {
		for (const { query, state } of snapshots) query.setState(state);
	});
	if (params.get("resilience") !== "ready") fail();
}
document.documentElement.classList.toggle(
	"dark",
	params.get("theme") === "dark",
);
document.documentElement.style.colorScheme =
	params.get("theme") === "dark" ? "dark" : "light";
const manifest = OsGadgetManifestSchema.parse({
	...(params.get("surface") === "feed"
		? {
				entry: "tedix:app/activity-feed",
				config: ActivityFeedConfigSchema.parse({
					version: 1,
					projects: [{ id: projectId, label: "Pine Studio" }],
					...(todayMode
						? {
								today: {
									outputId: todayOutputId,
									skillId: "77777777-7777-4777-8777-777777777777",
									tediId: "88888888-8888-4888-8888-888888888888",
									personId: "fictional-person",
									timeZone: "Europe/Berlin",
								},
							}
						: {}),
				}),
			}
		: {
				entry: "tedix:app/decision-deck",
				config: DecisionDeckConfigSchema.parse({
					version: 1,
					examples:
						params.get("cards") === "one"
							? [DECISION_DECK_EXAMPLES[4]]
							: params.get("cards") === "three"
								? [0, 1, 2].map((index) => ({
										...DECISION_DECK_EXAMPLES[4],
										proposal: `Review fictional customer story ${index + 1}?`,
									}))
								: DECISION_DECK_EXAMPLES,
					...(params.get("cards") === "one"
						? { defaultLowStakesToDelegate: false }
						: {}),
				}),
			}),
});
function ProofFrame({ children }: { children: ReactNode }) {
	const [target, setTarget] = useState<HTMLDivElement | null>(null);
	const [topbarTarget, setTopbarTarget] = useState<HTMLDivElement | null>(null);
	if (!params.has("shell"))
		return <main className="mx-auto max-w-5xl p-3 md:p-8">{children}</main>;
	return (
		<WorkToolbarTargetContext.Provider value={target}>
			<OsTopbarActionsTargetContext.Provider value={topbarTarget}>
				<div className="flex h-dvh flex-col">
					<header className="flex h-14 shrink-0 items-center justify-between border-b border-kumo-line px-4 font-semibold sm:px-6">
						Work
						<div ref={setTopbarTarget} />
					</header>
					<div className="fd-work-shell flex min-h-0 flex-1 flex-col">
						<section
							data-slot="page"
							className="fd-work-home mx-auto min-h-0 w-full flex-1 overflow-y-auto px-4 sm:px-6"
						>
							{children}
						</section>
						<div className="fd-work-bar">
							<nav className="fd-work-navigation">
								<a
									href="?shell&surface=feed"
									aria-current={
										params.get("surface") === "feed" ? "page" : undefined
									}
								>
									Feed
								</a>
								<a
									href="?shell&surface=question"
									aria-current={
										params.get("surface") !== "feed" ? "page" : undefined
									}
								>
									Deck 12
								</a>
							</nav>
							<div ref={setTarget} className="fd-work-toolbar-slot" />
						</div>
					</div>
				</div>
			</OsTopbarActionsTargetContext.Provider>
		</WorkToolbarTargetContext.Provider>
	);
}
function ProjectFilterProof() {
	const [value, setValue] = useState("all");
	const options = [
		{ value: "all", label: "All projects" },
		...Array.from({ length: 20 }, (_, i) => ({
			value: `project-${i}`,
			label: `Project ${i}`,
		})),
	];
	return (
		<DecisionFilterChip
			label={options.find((option) => option.value === value)?.label}
			ariaLabel="Decision project"
			value={value}
			onValueChange={setValue}
			options={options}
			searchable
		/>
	);
}
export function mountShortcutDialog() {
	const host = document.createElement("div");
	document.querySelector("header")!.append(host);
	createRoot(host).render(
		<Dialog>
			<DialogTrigger>Open shortcut dialog</DialogTrigger>
			<DialogContent>
				<DialogTitle>Shortcut ownership</DialogTitle>
				<DialogDescription>Keys stay with this dialog.</DialogDescription>
				<input aria-label="Dialog draft" />
			</DialogContent>
		</Dialog>,
	);
}

createRoot(document.getElementById("root")!).render(
	<QueryClientProvider client={client}>
		<ProofFrame>
			{params.get("surface") === "filters" ? (
				<ProjectFilterProof />
			) : params.get("surface") === "motion-failure" ? (
				<div className="feed-deck fd-deck">
					<WorkDecisionCard
						kind="decision"
						title="Keep the card when saving fails"
						askedBy="11111111-1111-4111-8111-111111111111 session"
						actor={{
							type: "external_agent",
							id: "fictional-laptop",
							harness: "codex",
						}}
						actions={[{ id: "approve", label: "Approve", intent: "approve" }]}
						onDecision={async () => {
							throw new Error("Could not save this choice");
						}}
					/>
				</div>
			) : (
				<WorkActorDirectoryContext.Provider
					value={
						new Map([
							[
								"external_agent:codex",
								{ name: "Pine laptop", for: { name: "Morgan Lee" } },
							],
						])
					}
				>
					{params.has("stalled") ? (
						<ActivityFeedApp
							config={ActivityFeedConfigSchema.parse(manifest.config)}
							navigation={{ filter: "stalled", showRunningNow: false }}
						/>
					) : (
						<WorkspaceAppRenderer manifest={manifest} />
					)}
				</WorkActorDirectoryContext.Provider>
			)}
		</ProofFrame>
	</QueryClientProvider>,
);
