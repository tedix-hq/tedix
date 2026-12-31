import { Check } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { ActivityHistory } from "@/components/activity-history";
import type { useApprovalInbox } from "@/components/approval-inbox";
import type { ApprovalFilter } from "@/components/approval-inbox-filters";
import type { ApprovalListItem } from "@/components/approval-inbox-items";
import { ProvisionalOutcomes } from "@/components/provisional-outcomes";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import { useNow } from "@/lib/use-now";
import { Button } from "@/components/kumo/button";
import { Collection } from "@/components/kumo/page";
import { Link } from "@/components/kumo/link";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { toast } from "@/components/kumo/toast";
import {
	WorkEmpty,
	WorkListSkeleton,
	WorkReadFailure,
} from "@/components/work-surface-primitives";
import { errorMessage } from "@/lib/orpc-error";
import { workItemsAwaitingMyApprovalQueryOptions } from "@/lib/query-options/work";
import { relativeTime } from "@/lib/time";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";
import { ApprovalCard } from "./work-approval-inbox-card";
import { ExpiredRequests } from "./work-approvals-expired";
import { ApprovalFilters, getApprovalRows } from "./work-approvals-filters";
import { HandedInCards } from "./work-hand-in-approval-cards";
import { WorkStartCards, type WorkStartRow } from "./work-start-approval-cards";

const DECIDED_LABELS: Record<string, string> = {
	approved: "Already approved",
	rejected: "Already rejected",
	cancelled: "Withdrawn",
	expired: "Expired",
};

type Inbox = ReturnType<typeof useApprovalInbox>;

export function NeedsYou({
	inbox,
	workStartPending,
	focusProposalId,
	focusApprovalId,
	focusedOnly,
	filter,
	onFilterChange,
}: {
	inbox: Inbox;
	workStartPending: readonly WorkStartRow[];
	focusProposalId?: string;
	focusApprovalId?: string;
	/** Show only the opened approval, without the list around it. */
	focusedOnly: boolean;
	filter: ApprovalFilter;
	onFilterChange: (filter: ApprovalFilter) => void;
}) {
	const now = useNow(inbox.items.length > 0, 5_000);
	const { filtered, filterLabel, urgent, routineGroups, recommended } =
		getApprovalRows(inbox.items, filter, now, focusApprovalId);
	const [confirmBulk, setConfirmBulk] = useState(false);
	const handedIn = useQuery(workItemsAwaitingMyApprovalQueryOptions());
	const handedInRows = handedIn.data?.data ?? [];
	const total = inbox.count;
	const focusedProposal = focusProposalId
		? workStartPending.find((row) => row.proposal.id === focusProposalId)
		: undefined;
	const hasFocusedProposal = Boolean(focusedProposal);
	const focusedApproval = focusApprovalId
		? inbox.items.find(
				(item) =>
					item.target.plane === "runtime" &&
					item.target.approvalId === focusApprovalId,
			)
		: undefined;
	const hasFocusedApproval = Boolean(focusedApproval);
	const isPastDue = (item: ApprovalListItem) =>
		item.expiresAt !== null && Date.parse(item.expiresAt) <= now;
	// The time can run out while the request is open; offer no buttons then.
	const focusedExpired =
		inbox.focusedExpired ??
		(focusedApproval && isPastDue(focusedApproval) ? focusedApproval : null);
	const pastDue = inbox.items.filter(isPastDue).length;
	// `refresh` is new on every render; the effect must follow only the count.
	const refresh = useRef(inbox.refresh);
	refresh.current = inbox.refresh;
	useEffect(() => {
		// Move it to Expired now instead of at the next scheduled read.
		if (pastDue > 0) void refresh.current();
	}, [pastDue]);
	const staleFocusedNotification =
		!inbox.loading &&
		!inbox.readError &&
		((Boolean(focusProposalId) && !hasFocusedProposal) ||
			(Boolean(focusApprovalId) &&
				!hasFocusedApproval &&
				!inbox.focusedExpired &&
				!inbox.focusedDecided));
	// The list can already contain the target while another inbox read
	// still keeps the card behind the loading placeholder.
	const focusedCardKey =
		inbox.focusedExpired?.key ??
		(inbox.loading || inbox.readError
			? undefined
			: (focusedProposal?.proposal.id ?? focusedApproval?.key));
	useEffect(() => {
		// On its own the card is already at the top, under the way back.
		if (focusedOnly || !focusedCardKey) return;
		const element = document.querySelector('[data-focused-approval="true"]');
		if (element && "scrollIntoView" in element) {
			element.scrollIntoView({ block: "center" });
		}
	}, [focusedOnly, focusedCardKey]);
	// The card leaves the list once decided, so the result is a toast that
	// shows wherever the person has scrolled to.
	async function decide(
		row: readonly ApprovalListItem[],
		choice: "approved" | "rejected",
		reason?: string,
	) {
		const result = await inbox.decide(row, choice, reason);
		if (!result) {
			toast.error("The decision could not be saved", {
				description: "The request is still waiting. Try again.",
			});
			return;
		}
		if (result.status === "approved") toast.success(result.message);
		else toast.message(result.message);
	}
	const renderCard = (item: ApprovalListItem) => (
		<ApprovalCard
			busy={inbox.isPending(item.key)}
			focused={
				item.target.plane === "runtime" &&
				item.target.approvalId === focusApprovalId
			}
			key={item.key}
			onDecide={(choice, reason) => void decide([item], choice, reason)}
			onRefresh={() => void inbox.refresh()}
			row={[item]}
		/>
	);
	return (
		<div className="grid gap-4 pb-28 md:pb-16">
			{focusedOnly ? null : (
				<ActivityHistory
					attentionOnly
					only="approvals"
					canRetry={inbox.canDecide}
					tediNames={inbox.tediNames}
				/>
			)}
			{focusedExpired ? (
				<Surface
					className="p-3"
					data-focused-approval="true"
					role="status"
					tier="panel"
				>
					<Text as="p" className="m-0" role="body">
						{sanitizeUntrustedText(focusedExpired.title)}. No one answered in
						time, so this did not happen. If it is still needed, ask for it
						again.
					</Text>
				</Surface>
			) : null}
			{inbox.focusedDecided ? (
				<Surface
					className="grid gap-1 p-3"
					data-focused-approval="true"
					role="status"
					tier="panel"
				>
					<Text as="p" className="m-0" role="body">
						{sanitizeUntrustedText(inbox.focusedDecided.item.title)}
					</Text>
					<Text as="p" className="m-0" role="body" tone="secondary">
						{DECIDED_LABELS[inbox.focusedDecided.status]}
						{inbox.focusedDecided.at
							? ` ${relativeTime(inbox.focusedDecided.at)}`
							: ""}
						. There is nothing left to decide.
						{inbox.focusedDecided.reason
							? ` Reason: ${sanitizeUntrustedText(inbox.focusedDecided.reason)}`
							: ""}
					</Text>
					<Link
						className="w-fit type-tedix-label"
						href="/work?tab=needs-you&type=approvals&approvals=history"
					>
						See it in History
					</Link>
				</Surface>
			) : null}
			{staleFocusedNotification ? (
				<Surface
					className="p-3"
					data-stale-notification="true"
					role="status"
					tier="panel"
				>
					<Text as="p" className="m-0" role="body" tone="secondary">
						This approval notification is no longer active. It may have already
						been decided, expired, or you may no longer have access.
					</Text>
				</Surface>
			) : null}
			{inbox.error ? (
				<Text as="p" className="m-0" role="body" tone="error">
					The decision could not be saved:{" "}
					{errorMessage(inbox.error, "something went wrong")}. The request is
					still waiting.
				</Text>
			) : null}
			{inbox.loading ? (
				<WorkListSkeleton />
			) : inbox.readError ? (
				<WorkReadFailure
					title="Approvals could not be loaded"
					error={inbox.readError}
					onRetry={inbox.retryReads}
					retrying={inbox.readRetrying}
				/>
			) : focusedOnly ? (
				focusedExpired ? null : focusedApproval ? (
					<Collection aria-label="Opened approval">
						{renderCard(focusedApproval)}
					</Collection>
				) : focusedProposal ? (
					<WorkStartCards
						rows={[focusedProposal]}
						focusProposalId={focusProposalId}
					/>
				) : null
			) : total === 0 && handedInRows.length === 0 ? (
				<WorkEmpty
					title="No requests awaiting approval"
					description="When an agent needs your approval, the request will appear here."
				/>
			) : (
				<>
					<div className="flex min-h-9 flex-wrap items-center justify-between gap-2">
						<Text
							as="p"
							className="m-0 tabular-nums"
							role="label"
							tone="secondary"
						>
							{total + (handedIn.data?.pagination.total ?? 0)} waiting
						</Text>
						{recommended.length > 1 ? (
							confirmBulk ? (
								<div className="flex flex-wrap items-center gap-2">
									<Button
										disabled={inbox.busy}
										icon={<Check size={14} />}
										onClick={async () => {
											setConfirmBulk(false);
											await decide(recommended, "approved");
										}}
										size="sm"
									>
										Approve these {recommended.length}
									</Button>
									<Button
										onClick={() => setConfirmBulk(false)}
										size="sm"
										variant="ghost"
									>
										Cancel
									</Button>
								</div>
							) : (
								<Button
									disabled={inbox.busy}
									onClick={() => setConfirmBulk(true)}
									size="sm"
									variant="secondary"
								>
									Approve {recommended.length} recommended
									{filterLabel ? ` for ${filterLabel}` : ""}
								</Button>
							)
						) : null}
					</div>
					{inbox.items.length > 0 ? (
						<ApprovalFilters
							items={inbox.items}
							filter={filter}
							onChange={onFilterChange}
						/>
					) : null}
					{inbox.items.length > 0 && filtered.length === 0 ? (
						<Text as="p" className="m-0" role="body" tone="secondary">
							No waiting requests match {filterLabel ?? "this filter"}. Clear
							the filter to see all {inbox.items.length}.
						</Text>
					) : null}
					{confirmBulk ? (
						<Text as="p" className="m-0" role="label" tone="secondary">
							Recommended for approval
							{filterLabel ? ` (filtered to ${filterLabel})` : ""}. Check each
							request before approving:{" "}
							{recommended
								.map((item) => sanitizeUntrustedText(item.title))
								.join("; ")}
							.
						</Text>
					) : null}
					{urgent.length > 0 ? (
						<Collection aria-label="Immediate approvals">
							{urgent.map(renderCard)}
						</Collection>
					) : null}
					{routineGroups.length > 0 ? (
						<Collapsible defaultOpen={urgent.length === 0 && !focusProposalId}>
							<CollapsibleDefaultTrigger>
								Waiting requests (
								{routineGroups.reduce(
									(count, group) => count + group.items.length,
									0,
								)}
								)
							</CollapsibleDefaultTrigger>
							<CollapsibleDefaultContent>
								{routineGroups.map((group) => (
									<section key={group.key}>
										<Text as="h3" role="label">
											{sanitizeUntrustedText(group.label)}
										</Text>
										<Collection aria-label={sanitizeUntrustedText(group.label)}>
											{group.items.map(renderCard)}
										</Collection>
									</section>
								))}
							</CollapsibleDefaultContent>
						</Collapsible>
					) : null}
					{inbox.hidden > 0 ? (
						<Text as="p" className="m-0" role="label" tone="secondary">
							{inbox.hidden} more are waiting. Decide some of these to see them.
						</Text>
					) : null}
					{workStartPending.length > 0 ? (
						<WorkStartCards
							rows={workStartPending}
							focusProposalId={focusProposalId}
						/>
					) : null}
				</>
			)}
			{focusedOnly ? null : (
				<>
					{handedInRows.length > 0 ? (
						<HandedInCards rows={handedInRows} />
					) : null}
					{inbox.expired.length > 0 ? <ExpiredRequests inbox={inbox} /> : null}
					<ProvisionalOutcomes
						canChange={inbox.canDecide}
						tediNames={inbox.tediNames}
					/>
				</>
			)}
		</div>
	);
}
