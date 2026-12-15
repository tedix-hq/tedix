import { Check } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { ActivityAutoApproval } from "@/components/activity-auto-approval";
import { ActivityHistory } from "@/components/activity-history";
import {
	type ApprovalListItem,
	type ApprovalFilter,
	collapseIdenticalItems,
	describeApprovalFilter,
	filterApprovalItems,
	isOpenDecision,
	useApprovalInbox,
} from "@/components/approval-inbox";
import { ApprovalProvenanceHistory } from "@/components/approval-provenance";
import { ProvisionalOutcomes } from "@/components/provisional-outcomes";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import {
	Collection,
	PageSection,
	SectionActions,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { Surface } from "@/components/kumo/surface";
import {
	Tabs,
	TabsContent,
	TabsList,
	TabsTrigger,
} from "@/components/kumo/tabs";
import { Text } from "@/components/kumo/text";
import { toast } from "@/components/kumo/toast";
import {
	WorkEmpty,
	WorkListSkeleton,
	WorkReadFailure,
} from "@/components/work-surface-primitives";
import { useOsFormattingPreferences } from "@/lib/format";
import { errorMessage } from "@/lib/orpc-error";
import { workItemsAwaitingMyApprovalQueryOptions } from "@/lib/query-options/work";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";
import { usePushConversation } from "@/lib/use-push-conversation";
import { expiryLabel } from "./approval-expiry";
import { ApprovalCard } from "./work-approval-inbox-card";
import { HandedInCards } from "./work-hand-in-approval-cards";
import { MutationError } from "./work-operations-shared";
import { WorkStartCards, type WorkStartRow } from "./work-start-approval-cards";
import { WorkStartHistory } from "./work-start-approval-history";

type ApprovalsTab = "needs-you" | "auto" | "history";

export function WorkApprovalsPage({
	focusProposalId,
	focusApprovalId,
	filter,
	onFilterChange,
}: {
	focusProposalId?: string;
	focusApprovalId?: string;
	/** The tedi and tool the list is narrowed to (carried in the URL). */
	filter?: ApprovalFilter;
	onFilterChange?: (filter: ApprovalFilter) => void;
} = {}) {
	const [localFilter, setLocalFilter] = useState<ApprovalFilter>({});
	const activeFilter = filter ?? localFilter;
	const changeFilter = onFilterChange ?? setLocalFilter;
	useOsFormattingPreferences();
	const visibilityKey = focusProposalId
		? `work-approval:${focusProposalId}`
		: focusApprovalId
			? `work-approval:${focusApprovalId}`
			: null;
	const visibilityRef = usePushConversation<HTMLDivElement>(visibilityKey);
	const inbox = useApprovalInbox({ focusApprovalId, showExpired: true });
	const { workStartPending, count: waiting } = inbox;
	const [tab, setTab] = useState<ApprovalsTab>("needs-you");
	return (
		<div ref={visibilityRef} className="grid min-w-0 gap-4">
			<Tabs
				className="gap-0"
				onValueChange={(value) => setTab(value as ApprovalsTab)}
				value={tab}
			>
				<TabsList aria-label="Approvals" variant="line">
					<TabsTrigger className="px-2!" value="needs-you">
						Waiting
						{waiting > 0 ? (
							<Badge className="ml-1.5 tabular-nums" variant="secondary">
								{waiting}
							</Badge>
						) : null}
					</TabsTrigger>
					<TabsTrigger className="px-2!" value="auto">
						Automatic rules
					</TabsTrigger>
					<TabsTrigger className="px-2!" value="history">
						History
					</TabsTrigger>
				</TabsList>
				<TabsContent className="pt-4" value="needs-you">
					<NeedsYou
						inbox={inbox}
						workStartPending={workStartPending}
						focusProposalId={focusProposalId}
						focusApprovalId={focusApprovalId}
						filter={activeFilter}
						onFilterChange={changeFilter}
					/>
				</TabsContent>
				<TabsContent className="pt-2 pb-28 md:pb-16" value="auto">
					<Text as="p" className="m-0 pb-1" role="body" tone="secondary">
						Choose what can run without asking each time. Existing permissions
						and safeguards still apply.
					</Text>
					<ActivityAutoApproval canChange={inbox.canDecide} />
				</TabsContent>
				<TabsContent className="pt-2 pb-28 md:pb-16" value="history">
					<ActivityHistory
						canRetry={inbox.canDecide}
						tediNames={inbox.tediNames}
					/>
					<div className="px-4 py-3">
						<ApprovalProvenanceHistory />
					</div>
					<WorkStartHistory />
				</TabsContent>
			</Tabs>
		</div>
	);
}

type Inbox = ReturnType<typeof useApprovalInbox>;

function NeedsYou({
	inbox,
	workStartPending,
	focusProposalId,
	focusApprovalId,
	filter,
	onFilterChange,
}: {
	inbox: Inbox;
	workStartPending: readonly WorkStartRow[];
	focusProposalId?: string;
	focusApprovalId?: string;
	filter: ApprovalFilter;
	onFilterChange: (filter: ApprovalFilter) => void;
}) {
	const filtered = filterApprovalItems(inbox.items, filter);
	const filterLabel = describeApprovalFilter(inbox.items, filter);
	const rows = collapseIdenticalItems(filtered);
	const recommended = filtered.filter(
		(item) => item.recommendation === "approved" && isOpenDecision(item),
	);
	const [confirmBulk, setConfirmBulk] = useState(false);
	const handedIn = useQuery(workItemsAwaitingMyApprovalQueryOptions());
	const handedInRows = handedIn.data?.data ?? [];
	const total = inbox.count;
	const hasFocusedProposal = Boolean(
		focusProposalId &&
		workStartPending.some((row) => row.proposal.id === focusProposalId),
	);
	const hasFocusedApproval = Boolean(
		focusApprovalId &&
		inbox.items.some(
			(item) =>
				item.target.plane === "runtime" &&
				item.target.approvalId === focusApprovalId,
		),
	);
	const staleFocusedNotification =
		!inbox.loading &&
		!inbox.readError &&
		((Boolean(focusProposalId) && !hasFocusedProposal) ||
			(Boolean(focusApprovalId) &&
				!hasFocusedApproval &&
				!inbox.focusedExpired));
	useEffect(() => {
		if (!focusProposalId && !focusApprovalId) return;
		const element = document.querySelector('[data-focused-approval="true"]');
		if (element && "scrollIntoView" in element) {
			element.scrollIntoView({ block: "center" });
		}
	}, [
		focusProposalId,
		focusApprovalId,
		hasFocusedProposal,
		hasFocusedApproval,
		inbox.focusedExpired?.key,
	]);
	// The card leaves the list once decided, so the result is a toast that
	// shows wherever the person has scrolled to.
	async function decide(
		row: readonly ApprovalListItem[],
		choice: "approved" | "rejected",
	) {
		const result = await inbox.decide(row, choice);
		if (!result) {
			toast.error("The decision could not be saved", {
				description: "The request is still waiting. Try again.",
			});
			return;
		}
		if (result.status === "approved") toast.success(result.message);
		else toast.message(result.message);
	}
	return (
		<div className="grid gap-4 pb-28 md:pb-16">
			<ActivityHistory
				attentionOnly
				only="approvals"
				canRetry={inbox.canDecide}
				tediNames={inbox.tediNames}
			/>
			{inbox.focusedExpired ? (
				<Surface
					className="p-3"
					data-focused-approval="true"
					role="status"
					tier="panel"
				>
					<Text as="p" className="m-0" role="body">
						{sanitizeUntrustedText(inbox.focusedExpired.title)}. This request
						expired.
					</Text>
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
							{total} waiting · soonest to expire first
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
					{rows.length > 0 ? (
						<Collection aria-label="Needs you">
							{rows.map((row) => (
								<ApprovalCard
									busy={row.some((item) => inbox.isPending(item.key))}
									focused={Boolean(
										focusApprovalId &&
										row.some(
											(item) =>
												item.target.plane === "runtime" &&
												item.target.approvalId === focusApprovalId,
										),
									)}
									key={row[0]!.key}
									onDecide={(choice) => void decide(row, choice)}
									onRefresh={() => void inbox.refresh()}
									row={row}
								/>
							))}
						</Collection>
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
			{handedInRows.length > 0 ? <HandedInCards rows={handedInRows} /> : null}
			{inbox.expired.length > 0 ? <ExpiredRequests inbox={inbox} /> : null}
			<ProvisionalOutcomes
				canChange={inbox.canDecide}
				tediNames={inbox.tediNames}
			/>
		</div>
	);
}

const ANY = "any";

function ApprovalFilters({
	items,
	filter,
	onChange,
}: {
	items: readonly ApprovalListItem[];
	filter: ApprovalFilter;
	onChange: (filter: ApprovalFilter) => void;
}) {
	const tedis: Record<string, string> = {
		[ANY]: "Any tedi",
	};
	const tools: Record<string, string> = { [ANY]: "Any tool" };
	for (const item of items) {
		if (item.tedi) tedis[item.tedi.id] = item.tedi.name;
		if (item.actionType) tools[item.actionType] = item.actionType;
	}
	// A filter from the URL stays visible even when nothing matches it now.
	if (filter.tedi && !tedis[filter.tedi]) tedis[filter.tedi] = filter.tedi;
	if (filter.tool && !tools[filter.tool]) tools[filter.tool] = filter.tool;
	const pick =
		(key: keyof ApprovalFilter) => (next: string | null | undefined) =>
			onChange({
				...filter,
				[key]: !next || next === ANY ? undefined : next,
			});
	return (
		<div className="grid gap-2 sm:grid-cols-2">
			{(
				[
					["tedi", "Tedi", tedis],
					["tool", "Tool", tools],
				] as const
			).map(([key, label, options]) => (
				<div className="grid min-w-0 gap-1" key={key}>
					<Text as="span" role="label" tone="secondary">
						{label}
					</Text>
					<Select
						value={filter[key] ?? ANY}
						items={options}
						onValueChange={pick(key)}
					>
						<SelectTrigger aria-label={label} className="w-full">
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							{Object.entries(options).map(([value, text]) => (
								<SelectItem key={value} value={value}>
									{text}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
				</div>
			))}
		</div>
	);
}

function ExpiredRequests({ inbox }: { inbox: Inbox }) {
	return (
		<PageSection aria-labelledby="expired-approvals-title">
			<SectionHeader>
				<SectionHeading>
					<SectionTitle id="expired-approvals-title">
						Expired · {inbox.expired.length}
					</SectionTitle>
					<SectionDescription>
						No one answered in time, so these did not run.
					</SectionDescription>
				</SectionHeading>
				<SectionActions>
					<Button
						disabled={inbox.clearExpired.isPending}
						onClick={() => inbox.clearExpired.mutate()}
						size="sm"
						variant="secondary"
					>
						Clear expired
					</Button>
				</SectionActions>
			</SectionHeader>
			<Collection aria-labelledby="expired-approvals-title">
				{inbox.expired.map((item) => (
					<li className="grid gap-1 px-4 py-2" key={item.key}>
						<Badge className="w-fit" variant="outline">
							{item.expiresAt ? (
								<time dateTime={item.expiresAt}>
									{expiryLabel(item.expiresAt)}
								</time>
							) : (
								"Expired"
							)}
						</Badge>
						<Text as="span" className="wrap-anywhere" role="label">
							{sanitizeUntrustedText(item.title)}
						</Text>
					</li>
				))}
			</Collection>
			<MutationError error={inbox.clearExpired.error} />
		</PageSection>
	);
}
