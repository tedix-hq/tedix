import { LoadError } from "@/components/kumo/alert";
import { ListSkeleton } from "@/components/list-skeleton";
import { LedgerRow, RelativeTime } from "@/components/work-ledger-row";
import { OfficeActivityTimeline } from "@/components/office-activity-timeline";
import { WeeklyDecisionDigest } from "@/components/weekly-decision-digest";
import { DeckAttentionMetrics } from "@/components/deck-attention-metrics";
import { OS_COPY } from "@/shared/os-copy";
import {
	officeAsk,
	decisionCaptureSummary,
} from "@/lib/work-interaction-display";
import { useQueries, useQuery } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { EntityAvatar } from "@/shared/entity-avatar";
import {
	Collapsible,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
} from "@/components/kumo/collapsible";
import { Badge } from "@/components/kumo/badge";
import {
	Card,
	CardAction,
	CardContent,
	CardHeader,
	CardTitle,
} from "@/components/kumo/card";
import {
	Empty,
	EmptyDescription,
	EmptyHeader,
	EmptyTitle,
} from "@/components/kumo/empty";
import { Link } from "@/components/kumo/link";
import { MetricGrid } from "@/components/kumo/metric-grid";
import { MetricTile } from "@/components/metric-tile";
import {
	Collection,
	PageSection,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { PageShell } from "@/components/kumo/page-shell";
import { OfficeReadError } from "@/components/office-read-error";
import { OfficeLeaderboard } from "@/components/office-leaderboard";
import { SessionRequestsSection } from "@/components/work-session-requests";
import { SessionRequestsSort } from "@/components/work-session-requests-sort";
import { SupportAttention } from "@/components/support-attention";
import { Skeleton } from "@/components/kumo/skeleton";
import { Text } from "@/components/kumo/text";
import { answerDeliveryLine } from "@/components/work-operations-shared";
import { latestDraftOf } from "@/components/work-interaction-draft";
import {
	agentSessionRequestsQueryOptions,
	captureHealthQueryOptions,
	notebookLessonsQueryOptions,
	replyDraftAcceptanceQueryOptions,
	workAgentSessionsQueryOptions,
	workInteractionDetailQueryOptions,
	workOfficeKnocksQueryOptions,
	workUrgentInteractionsQueryOptions,
} from "@/lib/query-options/work-operations";
import { tediRosterQueryOptions } from "@/lib/query-options/tedis";
import { userProfileQueryOptions } from "@/lib/query-options/admin";
import { useOsFormattingPreferences, formatCount } from "@/lib/format";
import { normalizeD1Timestamp, relativeTime, startOfToday } from "@/lib/time";
import { cn } from "@/lib/utils";
import { useOsOperationalContext } from "@/lib/use-os-preferences";

/** Knocks whose answer is looked up (one detail read each). */
const KNOCKS_SHOWN = 12;

function officeHasMoreKnocks(
	data: { hasMore?: boolean } | null | undefined,
): boolean {
	return Boolean(data?.hasMore);
}

function isToday(iso: string | null | undefined, since: string) {
	if (!iso) return false;
	const at = Date.parse(normalizeD1Timestamp(iso));
	return !Number.isNaN(at) && at >= Date.parse(since);
}

type Lane = "answered" | "you";

/** Where a knock went, in plain words. */
function knockOutcome(input: {
	urgent: boolean;
	/** An update: triage found it asks nothing of you (metadata.attention fyi). */
	fyi?: boolean;
	open: boolean;
	answeredByYou: boolean;
	draft: { delivery?: string | null; drafter: string } | null;
	/** Whether your answer reached the session that asked. */
	delivery?: { text: string } | null;
}): { lane: Lane; text: string } {
	if (input.answeredByYou && input.delivery)
		return { lane: "you", text: input.delivery.text };
	if (input.urgent)
		return {
			lane: "you",
			text: input.open
				? "Important, brought to you"
				: "Important, you answered",
		};
	if (input.draft?.delivery === "auto")
		return { lane: "answered", text: `Answered by ${input.draft.drafter}` };
	if (input.fyi) return { lane: "answered", text: "Update, nothing needed" };
	if (input.answeredByYou) return { lane: "you", text: "You answered" };
	if (input.draft)
		return {
			lane: "you",
			text: `${input.draft.drafter} wrote a reply for you to check`,
		};
	return {
		lane: "you",
		text: input.open ? "Needs you" : "Closed",
	};
}

/** The stored attention verdict (`metadata.attention.kind`), if any. */
function attentionOf(metadata: unknown): unknown {
	const attention = (metadata as { attention?: { kind?: unknown } } | null)
		?.attention;
	return attention?.kind;
}

export const NOTEBOOK_SUBJECTS = OS_COPY.notebookSubjects;
type NotebookSubject = (typeof NOTEBOOK_SUBJECTS)[number];

const SUBJECT_PATTERNS: Array<[NotebookSubject, RegExp]> = [
	[
		"Git",
		/\b(git|commit|push|pull request|branch|rebase|merge|worktree|stash)\b/i,
	],
	["Deploys", /\b(deploy\w*|ship|release|rollout|wrangler|production|prod)\b/i],
	["Work", /\b(work items?|board|claim|lease|ticket|issue|project|backlog)\b/i],
	["Agents", /\b(agents?|tedis?|sub-?agents?|sessions?|delegat\w*|model)\b/i],
];

/** Which notebook subject a lesson reads as; "Answers" when none matches. */
function lessonSubject(text: string): NotebookSubject {
	return (
		SUBJECT_PATTERNS.find(([, pattern]) => pattern.test(text))?.[0] ?? "Answers"
	);
}

/** "Learned from 3 replies" for a lesson that cites decisions. */
function learnedFromLine(
	learnedFrom: { replies: number } | null,
): string | null {
	if (!learnedFrom || learnedFrom.replies < 1) return null;
	return `Learned from ${learnedFrom.replies} ${learnedFrom.replies === 1 ? "reply" : "replies"}`;
}

export function OfficeSummarySentence({
	knocks,
	answered,
	waiting,
}: {
	knocks: number;
	answered: number;
	waiting: number;
}) {
	if (knocks === 0) return <>Quiet so far: no requests today.</>;
	if (waiting === 0)
		return (
			<>
				Nothing needs you. {answered} of today's {knocks} requests were answered
				for you.
			</>
		);
	return (
		<>
			{waiting} {waiting === 1 ? "thing needs" : "things need"} you. {answered}{" "}
			of today's {knocks} requests were answered for you.
		</>
	);
}

function useTodayKnocks(since: string) {
	const knocks = useQuery({
		...workOfficeKnocksQueryOptions(),
		select: (page) => ({
			...page,
			data: page.data.filter(
				(row) =>
					decisionCaptureSummary(row.request.metadata) &&
					isToday(row.request.requestedAt, since),
			),
		}),
	});
	const rows = knocks.data?.data ?? [];
	return {
		knocks,
		rows,
		more: officeHasMoreKnocks(knocks.data),
	};
}

function useTodayTotals(since: string) {
	const acceptance = useQuery(replyDraftAcceptanceQueryOptions(since));
	const urgent = useQuery(workUrgentInteractionsQueryOptions());
	const totals = (acceptance.data?.byTurnType ?? []).reduce(
		(sum, row) => ({
			answered: sum.answered + row.autoSent,
			corrected: sum.corrected + row.edited + row.replaced + row.overridden,
		}),
		{ answered: 0, corrected: 0 },
	);
	return {
		...totals,
		waiting: urgent.data?.data.length ?? 0,
		acceptance,
		urgent,
	};
}

function OfficeSummary({ since }: { since: string }) {
	const { knocks, rows } = useTodayKnocks(since);
	const totals = useTodayTotals(since);
	if (knocks.isError || totals.acceptance.isError || totals.urgent.isError)
		return "Review requests and replies from your agents.";
	if (
		knocks.isPending ||
		totals.acceptance.isPending ||
		totals.urgent.isPending
	)
		return "Reading today's requests…";
	return (
		<OfficeSummarySentence
			knocks={rows.length}
			answered={totals.answered}
			waiting={totals.waiting}
		/>
	);
}

/** The silent-failure line: zero turns on a working day means capture broke. */
function captureHealthLine(counts: {
	turns: number;
	drafts: number;
	lessons: number;
}): string {
	return `Health: ${counts.turns} turns · ${counts.drafts} drafts · ${counts.lessons} lessons today`;
}

function TodayTiles({ since }: { since: string }) {
	const { knocks, rows, more } = useTodayKnocks(since);
	const totals = useTodayTotals(since);
	const health = useQuery(captureHealthQueryOptions(since));
	const failures = [
		{ resource: "requests", query: knocks },
		{ resource: "reply outcomes", query: totals.acceptance },
		{ resource: "requests waiting for you", query: totals.urgent },
	].filter(({ query }) => query.isError);
	if (failures.length)
		return (
			<>
				{failures.map(({ resource, query }) => (
					<LoadError
						key={resource}
						title={`Couldn't load ${resource}`}
						error={query.error}
						onRetry={query.refetch}
						retrying={query.isFetching}
					/>
				))}
			</>
		);
	if (
		knocks.isPending ||
		totals.acceptance.isPending ||
		totals.urgent.isPending
	)
		return (
			<div
				className="grid grid-cols-2 gap-2 sm:grid-cols-4"
				role="status"
				aria-busy="true"
				aria-label="Loading today"
			>
				{["requests", "answered", "waiting", "corrected"].map((metric) => (
					<Skeleton key={metric} className="h-24" />
				))}
			</div>
		);
	return (
		<div className="grid gap-2">
			<TodayMetrics
				knocks={`${rows.length}${more ? "+" : ""}`}
				totals={totals}
			/>
			{health.isError ? (
				<OfficeReadError
					resource="capture health"
					error={health.error}
					onRetry={health.refetch}
					retrying={health.isFetching}
				/>
			) : health.data ? (
				<div className="grid gap-1">
					<Text as="p" role="label" tone="secondary">
						{captureHealthLine(health.data)}
					</Text>
					{health.data.turns === 0 ? (
						<Text as="p" role="label" tone="secondary">
							No agent turns captured today. Unattended sessions and context
							checks do not create requests.
						</Text>
					) : null}
				</div>
			) : null}
		</div>
	);
}

function TodayMetrics({
	knocks,
	totals,
}: {
	knocks: string;
	totals: ReturnType<typeof useTodayTotals>;
}) {
	useOsFormattingPreferences();
	return (
		<MetricGrid columns={4} appearance="bounded" aria-label="Today">
			<MetricTile
				className="py-4"
				emphasis="metric"
				tile={{
					state: "measured",
					label: "Requests today",
					value: knocks,
					window: "today",
					source: "requests",
				}}
			/>
			<MetricTile
				className="py-4"
				emphasis="metric"
				tile={{
					state: "measured",
					label: "Answered for you",
					value: formatCount(totals.answered),
					window: "today",
					source: "reply outcomes",
				}}
			/>
			<MetricTile
				className="py-4"
				emphasis="metric"
				tile={{
					state: "measured",
					label: "Needs you",
					value: formatCount(totals.waiting),
					window: "now",
					source: "open requests",
					href: "/work?tab=needs-you&type=questions",
				}}
			/>
			<MetricTile
				className="py-4"
				emphasis="metric"
				tile={{
					state: "measured",
					label: "You corrected",
					value: formatCount(totals.corrected),
					window: "today",
					source: "reply outcomes",
				}}
			/>
		</MetricGrid>
	);
}

function Knocks({ since }: { since: string }) {
	const { knocks, rows: today } = useTodayKnocks(since);
	const tedis = useQuery({ ...tediRosterQueryOptions(100), retry: false });
	const urgent = useQuery(workUrgentInteractionsQueryOptions());
	const rows = today.slice(0, KNOCKS_SHOWN);
	const details = useQueries({
		queries: rows.map((row) => ({
			...workInteractionDetailQueryOptions(row.request.id),
			staleTime: 30_000,
		})),
	});
	// Knocks present on first paint are not "new"; later arrivals slide in.
	const seen = useRef<Set<string> | null>(null);
	const firstPaint = seen.current === null;
	useEffect(() => {
		if (!knocks.data) return;
		seen.current ??= new Set();
		for (const row of rows) seen.current.add(row.request.id);
	});
	const names = new Map(
		(tedis.data?.data ?? []).map((tedi) => [
			tedi.id,
			tedi.displayName || tedi.name,
		]),
	);
	const failures = [
		{ resource: "requests", query: knocks },
		{ resource: "requests waiting for you", query: urgent },
		{ resource: "drafting tedis", query: tedis },
		...details.map((query) => ({ resource: "a request's reply", query })),
	].filter(({ query }) => query.isError);
	if (failures.length)
		return (
			<>
				{failures.map(({ resource, query }, index) => (
					<LoadError
						key={`${resource}-${index}`}
						title={`Couldn't load ${resource}`}
						error={query.error}
						onRetry={query.refetch}
						retrying={query.isFetching}
					/>
				))}
			</>
		);
	if (
		knocks.isPending ||
		urgent.isPending ||
		tedis.isPending ||
		details.some((query) => query.isPending)
	)
		return (
			<div role="status" aria-busy="true" aria-label="Loading requests">
				<ListSkeleton />
			</div>
		);
	const items = rows.map((row, index) => {
		const summary = decisionCaptureSummary(row.request.metadata);
		const draft = latestDraftOf(details[index]?.data);
		const drafter = draft
			? (names.get(draft.drafterId) ?? "Your chief of staff")
			: null;
		const open = row.effectiveState === "open";
		const delivery = answerDeliveryLine(row.request.metadata);
		const outcome = knockOutcome({
			urgent: summary?.urgency === "now",
			fyi: attentionOf(row.request.metadata) === "fyi",
			open,
			answeredByYou: row.responseCount > 0 && draft?.delivery !== "auto",
			draft: draft && drafter ? { delivery: draft.delivery, drafter } : null,
			delivery,
		});
		return {
			row,
			// An answer that has not reached its session still needs watching.
			open: open || Boolean(delivery?.pending),
			urgent: summary?.urgency === "now",
			outcome,
			drafter,
			drafterId: draft?.drafterId,
			arriving: !firstPaint && !seen.current?.has(row.request.id),
		};
	});
	// Every open important knock reaches "For you", not only the recent ones.
	const recentForYou = items.filter(
		(item) => item.outcome.lane === "you" && item.open,
	);
	const shown = new Set(recentForYou.map((item) => item.row.request.id));
	const forYou = [
		...(urgent.data?.data ?? [])
			.filter((row) => !shown.has(row.request.id))
			.map((row) => ({
				row,
				open: true,
				urgent: true,
				outcome: { lane: "you" as Lane, text: "Important, brought to you" },
				drafter: null,
				arriving: false,
			})),
		...recentForYou,
	].sort((a, b) =>
		b.row.request.requestedAt.localeCompare(a.row.request.requestedAt),
	);
	const answered = items.filter((item) => item.outcome.lane === "answered");
	const byTedi = new Map<string, typeof answered>();
	for (const item of answered) {
		const key = item.drafter ?? "Your chief of staff";
		byTedi.set(key, [...(byTedi.get(key) ?? []), item]);
	}
	return (
		<>
			<PageSection aria-labelledby="office-for-you-title">
				<SectionHeader>
					<SectionHeading>
						<SectionTitle id="office-for-you-title">Needs you</SectionTitle>
					</SectionHeading>
				</SectionHeader>
				{forYou.length ? (
					<Collection aria-label="Needs you">
						{forYou.map(({ row, urgent, outcome, arriving }) => (
							<LedgerRow
								key={row.request.id}
								className={arriving ? "office-knock-arrive" : undefined}
								title={
									<Link
										variant="record"
										href={`/work/interactions/${row.request.id}`}
										className="line-clamp-2 min-w-0 flex-1"
									>
										{officeAsk(row.request)}
									</Link>
								}
								actions={
									urgent ? (
										<Badge variant="warning" className="shrink-0">
											Important
										</Badge>
									) : null
								}
								meta={
									<>
										{outcome.text} ·{" "}
										<RelativeTime at={row.request.requestedAt} />
									</>
								}
							/>
						))}
					</Collection>
				) : (
					<Empty appearance="quiet">
						<EmptyHeader>
							<EmptyTitle>Nothing needs you</EmptyTitle>
							<EmptyDescription>
								Important requests and replies waiting for your OK land here.
							</EmptyDescription>
						</EmptyHeader>
					</Empty>
				)}
			</PageSection>
			<PageSection aria-labelledby="office-answered-title">
				<SectionHeader>
					<SectionHeading>
						<SectionTitle id="office-answered-title">
							Answered for you
						</SectionTitle>
						<SectionDescription>
							Routine requests your tedis replied to the way you would.
						</SectionDescription>
					</SectionHeading>
				</SectionHeader>
				{byTedi.size ? (
					<div className="grid gap-3">
						{[...byTedi].map(([tedi, list]) => (
							<Card key={tedi} size="sm">
								<CardHeader>
									<CardTitle className="flex min-w-0 items-center gap-3">
										<EntityAvatar
											id={list[0]?.drafterId ?? "chief-of-staff"}
											name={tedi}
											image={
												tedis.data?.data.find(
													(row) => row.id === list[0]?.drafterId,
												)?.avatar
											}
											kind="tedi"
											className="size-6"
										/>
										<span className="truncate">{tedi}</span>
									</CardTitle>
									<CardAction>
										<Badge variant="secondary">{list.length}</Badge>
									</CardAction>
								</CardHeader>
								<CardContent>
									<Collection appearance="inline">
										{list.map(({ row, arriving }) => (
											<LedgerRow
												key={row.request.id}
												className={arriving ? "office-knock-arrive" : undefined}
												title={
													<Link
														variant="record"
														href={`/work/interactions/${row.request.id}`}
														className="min-w-0 flex-1 truncate"
													>
														{officeAsk(row.request)}
													</Link>
												}
												meta={<RelativeTime at={row.request.requestedAt} />}
											/>
										))}
									</Collection>
								</CardContent>
							</Card>
						))}
					</div>
				) : (
					<Empty appearance="inline" title="None yet today." />
				)}
			</PageSection>
		</>
	);
}

/** Active means something happened in the last 15 minutes. */
export const ACTIVE_WINDOW_MS = 15 * 60_000;

function isActive(iso: string | null | undefined, now: number) {
	if (!iso) return false;
	const at = Date.parse(normalizeD1Timestamp(iso));
	return !Number.isNaN(at) && now - at <= ACTIVE_WINDOW_MS;
}

/** Knocks per hour over the last 24 hours, oldest first. */
function knocksPerHour(requestedAt: string[], now: number): number[] {
	const hours = Array.from({ length: 24 }, () => 0);
	for (const iso of requestedAt) {
		const age = now - Date.parse(normalizeD1Timestamp(iso));
		if (Number.isNaN(age) || age < 0 || age >= 24 * 3_600_000) continue;
		hours[23 - Math.floor(age / 3_600_000)]! += 1;
	}
	return hours;
}

type SeenSession = { harness: string; key: string; at: string };

/**
 * Sessions seen through their captured turns. The status board stays empty
 * when the hooks report under an agent identity, but every finished turn
 * still lands as a decision-capture interaction carrying host and session.
 */
function sessionsFromKnocks(
	rows: Array<{ request: { requestedAt: string; metadata?: unknown } }>,
): SeenSession[] {
	return rows.flatMap((row) => {
		const meta = row.request.metadata as
			| { host?: unknown; sessionId?: unknown }
			| null
			| undefined;
		return typeof meta?.host === "string" && typeof meta.sessionId === "string"
			? [
					{
						harness: meta.host,
						key: meta.sessionId,
						at: row.request.requestedAt,
					},
				]
			: [];
	});
}

/** A session silent this long has ended, whether or not it said so. */
const SESSION_ENDED_MS = 12 * 3_600_000;

/** Distinct sessions: active within 15 minutes, idle within 12 hours. */
export function sessionActivity(seen: SeenSession[], now: number) {
	const latest = new Map<string, number>();
	for (const entry of seen) {
		const at = Date.parse(normalizeD1Timestamp(entry.at));
		if (Number.isNaN(at)) continue;
		latest.set(entry.key, Math.max(latest.get(entry.key) ?? 0, at));
	}
	let active = 0;
	let idle = 0;
	for (const at of latest.values()) {
		if (now - at <= ACTIVE_WINDOW_MS) active += 1;
		else if (now - at <= SESSION_ENDED_MS) idle += 1;
	}
	return { active, idle };
}

function Activity({
	canReadSessions,
	checkingAccess,
}: {
	canReadSessions: boolean;
	checkingAccess: boolean;
}) {
	useOsFormattingPreferences();
	const sessions = useQuery({
		...workAgentSessionsQueryOptions(),
		enabled: canReadSessions,
	});
	const tedis = useQuery({ ...tediRosterQueryOptions(100), retry: false });
	const knocks = useQuery(workOfficeKnocksQueryOptions());
	const now = Date.now();
	const seen = [
		...(sessions.data?.sessions ?? [])
			.filter((session) => session.effectiveState !== "ended")
			.map((session) => ({
				harness: session.harness,
				key: session.sessionKey,
				at:
					session.effectiveState === "working"
						? new Date(now).toISOString()
						: session.lastEventAt,
			})),
		...sessionsFromKnocks(knocks.data?.data ?? []),
	];
	const harnesses = [...new Set(seen.map((entry) => entry.harness))]
		.sort()
		.map((harness) => ({
			harness,
			...sessionActivity(
				seen.filter((entry) => entry.harness === harness),
				now,
			),
		}));
	const hours = knocksPerHour(
		(knocks.data?.data ?? []).map((row) => row.request.requestedAt),
		now,
	);
	const peak = Math.max(1, ...hours);
	const roster = tedis.data?.data ?? [];
	return (
		<Card size="sm" aria-labelledby="office-activity-title">
			<CardHeader className="flex items-center gap-2">
				<CardTitle id="office-activity-title" className="flex-1">
					Live sessions
				</CardTitle>
				{knocks.isError ? (
					<OfficeReadError
						resource="request activity"
						error={knocks.error}
						onRetry={knocks.refetch}
						retrying={knocks.isFetching}
					/>
				) : knocks.isPending ? (
					<Skeleton
						className="h-4 w-24"
						aria-label="Loading request activity"
					/>
				) : (
					<svg
						viewBox="0 0 96 16"
						className="h-4 w-24 text-kumo-brand"
						role="img"
						aria-label={`Requests per hour, last 24 hours: ${hours.reduce((a, b) => a + b, 0)} in all`}
					>
						{hours.map((count, index) => {
							const height = count ? Math.max(2, (count / peak) * 16) : 1;
							return (
								<rect
									key={index}
									x={index * 4}
									y={16 - height}
									width={2.5}
									height={height}
									rx={1}
									fill="currentColor"
									opacity={count ? 1 : 0.25}
								>
									<title>
										{`${count} ${count === 1 ? "request" : "requests"}, ${23 - index === 0 ? "this hour" : `${23 - index}h ago`}`}
									</title>
								</rect>
							);
						})}
					</svg>
				)}
			</CardHeader>
			<CardContent className="grid gap-3">
				<div className="flex flex-wrap items-baseline gap-x-6 gap-y-1">
					<Text as="span" role="label" tone="secondary" className="w-14">
						Sessions
					</Text>
					{checkingAccess ? (
						<Skeleton
							className="h-4 w-48"
							aria-label="Checking session access"
						/>
					) : !canReadSessions ? (
						<Text tone="secondary">
							Agent sessions are unavailable for this account.
						</Text>
					) : sessions.isError ? (
						<OfficeReadError
							resource="sessions"
							error={sessions.error}
							onRetry={sessions.refetch}
							retrying={sessions.isFetching}
						/>
					) : sessions.isPending ? (
						<Skeleton className="h-4 w-48" aria-label="Loading sessions" />
					) : !harnesses.length ? (
						<Text tone="secondary">No session activity reported</Text>
					) : (
						harnesses.map(({ harness, active, idle }) => (
							<Text key={harness} as="span" role="body">
								{harness}{" "}
								<Text as="span" role="body" tone="strong" weight="semibold">
									{active}
								</Text>{" "}
								active
								<Text as="span" role="body" tone="secondary">
									{" "}
									/ {idle} idle
								</Text>
							</Text>
						))
					)}
				</div>
				<div className="flex flex-wrap items-center gap-x-6 gap-y-2">
					<Text as="span" role="label" tone="secondary" className="w-14">
						Tedis
					</Text>
					{tedis.isError ? (
						<OfficeReadError
							resource="tedis"
							error={tedis.error}
							onRetry={tedis.refetch}
							retrying={tedis.isFetching}
						/>
					) : tedis.isPending ? (
						<Skeleton className="h-8 w-48" aria-label="Loading tedis" />
					) : roster.length ? (
						<div className="flex flex-wrap gap-1.5">
							{roster.map((tedi) => {
								const name = tedi.displayName || tedi.name;
								const active = isActive(tedi.lastActivityAt, now);
								return (
									<span
										key={tedi.id}
										title={`${name}: ${tedi.lastActivityAt ? `active ${relativeTime(tedi.lastActivityAt)}` : "no activity yet"}`}
									>
										<EntityAvatar
											id={tedi.id}
											name={name}
											image={tedi.avatar}
											kind="tedi"
											className={cn(
												"size-6",
												active ? "ring-2 ring-kumo-brand" : "opacity-40",
											)}
										/>
									</span>
								);
							})}
						</div>
					) : (
						<Text as="span" role="body" tone="secondary">
							No tedis yet.
						</Text>
					)}
				</div>
			</CardContent>
		</Card>
	);
}

function Notebook({ since }: { since: string }) {
	const lessons = useQuery(notebookLessonsQueryOptions());
	const profile = useQuery({ ...userProfileQueryOptions(), retry: false });
	const firstName = profile.data?.name?.trim().split(/\s+/)[0];
	const title = firstName ? `How ${firstName} works` : "How you work";
	const groups = NOTEBOOK_SUBJECTS.map(
		(subject) =>
			[
				subject,
				(lessons.data?.lessons ?? []).filter(
					(lesson) => lessonSubject(lesson.text) === subject,
				),
			] as const,
	).filter(([, list]) => list.length > 0);
	return (
		<PageSection aria-labelledby="office-notebook-title">
			<SectionHeader>
				<SectionHeading>
					<SectionTitle id="office-notebook-title">{title}</SectionTitle>
					<SectionDescription>
						Every session reads this notebook before it starts. Your corrections
						add to it.
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			{lessons.isPending ? (
				<div role="status" aria-busy="true" aria-label="Loading notebook">
					<ListSkeleton />
				</div>
			) : lessons.isError ? (
				<LoadError
					title="Couldn't load the notebook"
					error={lessons.error}
					onRetry={lessons.refetch}
					retrying={lessons.isFetching}
				/>
			) : groups.length === 0 ? (
				<Empty appearance="quiet">
					<EmptyHeader>
						<EmptyTitle>The notebook is empty</EmptyTitle>
						<EmptyDescription>
							Lines appear after you correct a session.
						</EmptyDescription>
					</EmptyHeader>
				</Empty>
			) : (
				<div className="grid gap-3">
					{groups.map(([subject, list]) => (
						<Card key={subject} size="sm">
							<CardHeader>
								<CardTitle>{subject}</CardTitle>
								<CardAction>
									<Text as="span" role="label" tone="secondary">
										{list.length}
									</Text>
								</CardAction>
							</CardHeader>
							<CardContent>
								<Collection appearance="inline">
									{list.map((lesson) => {
										const source = learnedFromLine(lesson.learnedFrom);
										const fresh = isToday(lesson.addedAt, since);
										return (
											<LedgerRow
												key={lesson.id}
												title={
													<span title={lesson.id} className="line-clamp-4">
														{lesson.text}
													</span>
												}
												meta={
													source || fresh ? (
														<span className="flex flex-wrap items-center gap-2">
															{source}
															{fresh ? (
																<Badge variant="success">New today</Badge>
															) : null}
														</span>
													) : null
												}
											/>
										);
									})}
								</Collection>
							</CardContent>
						</Card>
					))}
				</div>
			)}
		</PageSection>
	);
}

export function OfficeApp() {
	const since = startOfToday();
	const context = useOsOperationalContext();
	const canReadSessions = context.data?.panelAccess?.agentSessions === true;
	const requests = useQuery({
		...agentSessionRequestsQueryOptions(),
		enabled: canReadSessions,
	});
	return (
		<PageShell
			width="lg"
			title="For you"
			description={<OfficeSummary since={since} />}
			announceDescription
			data-workspace-app-entry="office"
		>
			<Knocks since={since} />
			<div className="grid gap-5">
				<TodayTiles since={since} />
				<Activity
					canReadSessions={canReadSessions}
					checkingAccess={context.isPending}
				/>
			</div>
			<Collapsible>
				<CollapsibleDefaultTrigger>Decision context</CollapsibleDefaultTrigger>
				<CollapsibleDefaultContent>
					<div className="grid gap-5">
						<DeckAttentionMetrics />
						<WeeklyDecisionDigest />
					</div>
				</CollapsibleDefaultContent>
			</Collapsible>
			<OfficeActivityTimeline />
			<OfficeLeaderboard />
			<Notebook since={since} />
			<SupportAttention />
			{!context.isPending && !canReadSessions && (
				<Text tone="secondary">
					Session requests are unavailable for this account.
				</Text>
			)}
			{canReadSessions && requests.data && (
				<>
					<SessionRequestsSort rows={requests.data.data} />
					<SessionRequestsSection
						rows={requests.data.data}
						unprocessedEvents={requests.data.unprocessedEvents}
					/>
				</>
			)}
			{canReadSessions && requests.isError && (
				<OfficeReadError
					resource="your requests"
					error={requests.error}
					onRetry={requests.refetch}
					retrying={requests.isFetching}
				/>
			)}
		</PageShell>
	);
}
