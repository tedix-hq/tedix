import { useEffect, useState } from "react";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { workspaceChatApprovalsQueryOptions } from "@/lib/workspace-unread";
import { LoadError } from "@/components/kumo/alert";
import { ChoiceEffects } from "@/components/choice-effects";
import { Badge, type BadgeVariant } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Empty } from "@/components/kumo/empty";
import {
	LayerCard,
	LayerCardPrimary,
	LayerCardSecondary,
} from "@/components/kumo/layer-card";
import { Link } from "@/components/kumo/link";
import { ListSkeleton } from "@/components/list-skeleton";
import { Text } from "@/components/kumo/text";
import { needsYouLabel } from "@/lib/use-needs-you";
import { LIVE_QUERY_META } from "@/lib/live-meta";
import { osQuery } from "@/lib/os-query-options";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { useOmitRefused } from "@/lib/use-omit-refused";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";
import { workHref, type NeedsYouType } from "@/lib/work-home-search";
import { formatCount } from "@/lib/format";
import { absoluteTime } from "@/lib/time";
import { useNow } from "@/lib/use-now";
import { needsYouPriority, useNeedsYouList } from "./use-needs-you-list";
import { HandedInCards } from "./work-hand-in-approval-cards";
import { PendingRuleActions } from "./memory-rule-editor";

const needsYouHref = workHref({ tab: "needs-you" });

const actions: Record<NeedsYouType, { label: string; variant: BadgeVariant }> =
	{
		decisions: { label: "Decide", variant: "warning" },
		approvals: { label: "Review request", variant: "warning" },
		questions: { label: "Answer", variant: "warning" },
		proposed: { label: "Review", variant: "info" },
	};

/** Home and Inbox show pending chat approvals alongside the Work queue. */
export function NeedsYouCard({
	limit,
	prioritize = false,
	inlineHandIns = false,
	inlineRuleApprovals = false,
}: {
	limit: number;
	prioritize?: boolean;
	inlineHandIns?: boolean;
	inlineRuleApprovals?: boolean;
}) {
	const list = useNeedsYouList();
	const chatApprovals = useOmitRefused()(
		useQuery(workspaceChatApprovalsQueryOptions()),
	);
	const chats = chatApprovals.data?.chats ?? [];
	const role = useOsOperationalContext().data?.authority.role;
	const showRules =
		inlineRuleApprovals && (role === "owner" || role === "admin");
	const ruleApprovals = useInfiniteQuery({
		...osQuery.rules.listPendingApprovals.infiniteOptions({
			input: (offset: number) => ({ limit, offset }),
			initialPageParam: 0,
			getNextPageParam: (page) => page.nextOffset ?? undefined,
		}),
		enabled: showRules,
		meta: LIVE_QUERY_META,
		staleTime: 0,
	});
	const rules = showRules
		? (ruleApprovals.data?.pages.flatMap((page) => page.rules) ?? [])
		: [];
	const now = new Date(useNow(list.rows.length > 0, 60_000));
	const handIns = inlineHandIns ? list.handInRows : undefined;
	const requests = inlineHandIns
		? list.rows.filter((row) => !row.handIn)
		: list.rows;
	// The queue is newest first. Stable sorting preserves recency within a rank.
	const ranked = (prioritize ? requests : requests.slice(0, limit)).map((row) =>
		needsYouPriority(row, now),
	);
	if (prioritize) ranked.sort((a, b) => a.rank - b.rank);
	const visible = ranked.slice(0, limit);
	const shown = visible.map(({ row, reason }) => {
		const sameTitle = visible.filter(
			(other) => other.row.key !== row.key && other.row.title === row.title,
		);
		const context = [];
		if (sameTitle.length) {
			const recordId = row.key.slice(row.key.indexOf(":") + 1);
			const run = row.skillRunId?.slice(0, 8);
			const distinctRun =
				run &&
				!sameTitle.some((other) => other.row.skillRunId?.startsWith(run));
			context.push(
				row.at && absoluteTime(row.at),
				row.detail,
				distinctRun
					? `Run ${run}`
					: `${row.type === "proposed" ? "Work" : "Request"} ${recordId.slice(0, 8)}`,
			);
		}
		const count = row.blockedWorkItems?.length ?? 0;
		const blocks = count
			? `Blocks ${formatCount(count)} ${count === 1 ? "task" : "tasks"}`
			: null;
		return {
			...row,
			detail: [reason, blocks, ...context].filter(Boolean).join(" · "),
		};
	});
	const first = prioritize ? visible.filter((item) => item.priority).length : 0;
	const total = list.total + chats.length + rules.length;
	const pending =
		!list.ready ||
		list.settling ||
		chatApprovals.isPending ||
		(showRules && ruleApprovals.isPending);
	// Requests come from several reads. Drawing them one read at a time moved the
	// row under a person's pointer, so the first list waits for all of them.
	const [settled, setSettled] = useState(false);
	if (!settled && !pending) setSettled(true);
	useEffect(() => {
		// One slow read must not hide what the others found.
		const timeout = setTimeout(() => setSettled(true), 1_500);
		return () => clearTimeout(timeout);
	}, []);
	const ruleError = showRules ? ruleApprovals.error : null;
	const failed =
		list.failed || list.partial || chatApprovals.isError || Boolean(ruleError);
	const more =
		list.more ||
		chatApprovals.data?.partial ||
		(showRules && ruleApprovals.hasNextPage);
	const rows = [
		...shown.slice(0, first),
		...chats.map((chat) => ({
			key: `chat-approval:${chat.workspaceId}:${chat.conversationId}`,
			title: chat.title,
			detail: [
				chat.conversationTitle || "Untitled chat",
				chat.workspaceName,
				...(chat.count > 1 ? [`${chat.count} changes waiting`] : []),
			].join(" · "),
			href: `/workspace/${chat.workspaceId}?${new URLSearchParams({
				pane: "chat",
				conversation: chat.conversationId,
				chatApproval: chat.approvalId,
			})}`,
			type: "approvals" as const,
		})),
		...shown.slice(first),
	];
	// One kind of request needs no pill on every row; the heading says it.
	const mixed = new Set(rows.map((row) => row.type)).size > 1;
	return (
		<LayerCard data-needs-you="">
			<LayerCardSecondary className="flex min-w-0 flex-wrap items-center justify-between gap-2">
				<div className="flex min-w-0 items-center gap-2">
					<Text as="h2" role="label" weight="semibold" tone="strong">
						Needs you
					</Text>
					{total > 0 && (
						<Badge variant="warning" className="tabular-nums">
							{needsYouLabel(total, Boolean(more) || failed || pending)}
						</Badge>
					)}
					{pending && !failed && (rows.length > 0 || rules.length > 0) && (
						<Text
							as="span"
							role="caption"
							tone="secondary"
							className="truncate max-sm:sr-only"
							aria-live="polite"
						>
							Checking for requests…
						</Text>
					)}
				</div>
				<Link href={needsYouHref} variant="navigation">
					Open in Work
				</Link>
			</LayerCardSecondary>
			<LayerCardPrimary className="p-0">
				{failed && (
					<LoadError
						title="Some requests could not be loaded"
						error={chatApprovals.error ?? ruleError ?? list.error}
						onRetry={() =>
							Promise.all([
								list.retry(),
								chatApprovals.refetch(),
								showRules ? ruleApprovals.refetch() : undefined,
							])
						}
					/>
				)}
				{chatApprovals.data?.partial && (
					<Text as="p" className="px-4 py-3" tone="secondary">
						Some chat approvals may be missing.
					</Text>
				)}
				{rules.length > 0 && (
					<ul
						aria-label="Team rules waiting for approval"
						className="m-0 grid list-none divide-y divide-kumo-hairline p-0"
					>
						{rules.map((rule) => (
							<li key={rule.id} className="grid gap-2 px-4 py-3">
								<Text
									as="h3"
									role="control"
									className="whitespace-pre-wrap wrap-anywhere"
								>
									Rule waiting: {sanitizeUntrustedText(rule.text)}
								</Text>
								<Text role="caption" tone="secondary">
									{rule.authorName
										? `Written by ${sanitizeUntrustedText(rule.authorName)}`
										: "Author name unavailable"}
								</Text>
								<ChoiceEffects
									choices={[
										{
											label: "Approve",
											effect:
												"Every tedi in your organization follows this rule.",
										},
										{
											label: "Decline",
											effect: "The rule does not take effect.",
										},
									]}
									advice=""
								/>
								<PendingRuleActions key={rule.revision} rule={rule} />
							</li>
						))}
					</ul>
				)}
				{showRules && ruleApprovals.hasNextPage && (
					<div className="px-4 py-2">
						<Button
							variant="secondary"
							disabled={ruleApprovals.isFetching}
							onClick={() => void ruleApprovals.fetchNextPage()}
						>
							Show more rules
						</Button>
					</div>
				)}
				{!settled && !failed ? (
					<div
						aria-busy="true"
						aria-label="Loading requests"
						className="px-4 py-1"
					>
						<ListSkeleton rows={limit} rowClassName="h-9" />
					</div>
				) : rows.length > 0 ? (
					<ul className="m-0 grid list-none divide-y divide-kumo-hairline p-0">
						{rows.map((row) => {
							const { label, variant } = actions[row.type];
							return (
								<li key={row.key} className="min-w-0">
									<Link
										className="flex w-full min-w-0 items-center gap-3 rounded-none px-4 py-2.5"
										href={row.href}
										variant="collection"
									>
										<span className="grid min-w-0 flex-1 wrap-anywhere">
											<Text as="span" role="control">
												{sanitizeUntrustedText(row.title)}
											</Text>
											{row.type === "proposed" && row.proposalSummary && (
												<Text as="span" role="caption" tone="secondary">
													{row.proposalSummary}
												</Text>
											)}
											{row.detail && (
												<Text as="span" role="caption" tone="secondary">
													{sanitizeUntrustedText(row.detail)}
												</Text>
											)}
										</span>
										{(mixed || row.type === "approvals") && (
											<Badge className="shrink-0" variant={variant}>
												{label}
											</Badge>
										)}
									</Link>
								</li>
							);
						})}
					</ul>
				) : list.total > 0 && !handIns?.length ? (
					<Text as="p" className="px-4 py-3" tone="secondary">
						Open Work to review the waiting proposals.
					</Text>
				) : handIns?.length || rules.length ? null : !failed && !more ? (
					<Empty
						appearance="inline"
						className="px-4! py-4!"
						title="Nothing needs you"
					/>
				) : null}
				{handIns?.length ? (
					<div className="p-4">
						<HandedInCards rows={handIns} />
					</div>
				) : null}
			</LayerCardPrimary>
		</LayerCard>
	);
}
