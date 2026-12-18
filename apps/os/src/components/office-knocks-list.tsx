import { LoadError } from "@/components/kumo/alert";
import { ListSkeleton } from "@/components/list-skeleton";
import { LedgerRow, RelativeTime } from "@/components/work-ledger-row";
import {
	officeAsk,
	decisionCaptureSummary,
} from "@/lib/work-interaction-display";
import { useQueries, useQuery } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { EntityAvatar } from "@/shared/entity-avatar";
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
import {
	Collection,
	PageSection,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { answerDeliveryLine } from "@/components/work-operations-shared";
import { latestDraftOf } from "@/components/work-interaction-draft";
import {
	workInteractionDetailQueryOptions,
	workUrgentInteractionsQueryOptions,
} from "@/lib/query-options/work-operations";
import { tediRosterQueryOptions } from "@/lib/query-options/tedis";
import { knockOutcome, attentionOf } from "@/components/office-knocks";
import { useTodayKnocks } from "@/components/office-summary";
import type { Lane } from "@/components/office-knocks";

/** Knocks whose answer is looked up (one detail read each). */
const KNOCKS_SHOWN = 12;

export function Knocks({ since }: { since: string }) {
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
	if (knocks.isPending || urgent.isPending)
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
				{tedis.isError && (
					<LoadError
						title="Couldn't load tedi names"
						error={tedis.error}
						onRetry={tedis.refetch}
						retrying={tedis.isFetching}
					/>
				)}
				{rows.map(({ request }, index) => {
					const detail = details[index];
					if (!detail?.isError) return null;
					return (
						<LoadError
							key={request.id}
							title="Couldn't load a request's reply"
							help={
								<Link
									variant="record"
									href={`/work/interactions/${request.id}`}
								>
									{officeAsk(request)}
								</Link>
							}
							error={detail.error}
							onRetry={detail.refetch}
							retrying={detail.isFetching}
						/>
					);
				})}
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
