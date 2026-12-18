import {
	CaretRight,
	ChatCircle,
	Check,
	CheckCircle,
	Pulse,
	ShieldCheck,
	X,
} from "@phosphor-icons/react";
import { errorMessage } from "@/lib/orpc-error";
import { WithTooltip } from "@/components/kumo/tooltip";
import { type ReactNode, useState } from "react";
import { ActivityAutoApproval } from "@/components/activity-auto-approval";
import { ActivityHistory } from "@/components/activity-history";
import { WorkspaceActivity } from "@/components/workspace-activity";
import { UnreadBadge, UnreadDot } from "@/components/unread-badge";
import { UnreadList } from "@/components/unread-list";
import { useUnreadTotal } from "@/lib/workspace-unread";
import { needsYouLabel, useNeedsYou } from "@/lib/use-needs-you";
import { MachineApprovalReview } from "@/components/machine-approval-review";
import { McpApprovalReview } from "@/components/mcp-approval-review";
import {
	type ApprovalChoice,
	useApprovalInbox,
} from "@/components/approval-inbox";
import {
	collapseIdenticalItems,
	groupApprovalItems,
} from "@/components/approval-inbox-filters";
import type { ApprovalListItem } from "@/components/approval-inbox-items";
import { resolutionNote } from "@/components/chat-approval-data";
import { EntityAvatar } from "@/shared/entity-avatar";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import {
	Collapsible,
	CollapsibleContent,
	CollapsibleTrigger,
} from "@/components/kumo/collapsible";
import { Empty } from "@/components/kumo/empty";
import { IconFrame } from "@/components/kumo/icon-frame";
import { Link } from "@/components/kumo/link";
import { SegmentedControl } from "@/components/kumo/segmented-control";
import { Surface } from "@/components/kumo/surface";
import {
	PopoverContent,
	PopoverDescription,
	PopoverRoot,
	PopoverTitle,
	PopoverTrigger,
} from "@/components/kumo/popover";
import {
	Tabs,
	TabsContent,
	TabsList,
	TabsTrigger,
} from "@/components/kumo/tabs";
import { Text } from "@/components/kumo/text";
import { WORK_COUNT_DEFINITIONS } from "@/lib/work-counts";
import { absoluteTime, relativeTime } from "@/lib/time";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";

type ActivityTab = "review" | "unread" | "auto" | "history" | "workspace";

/** Inside a workspace: what belongs to it, or the whole organization. */
export type ActivityScope = "workspace" | "everywhere";

const ACTIVITY_SCOPES: readonly { value: ActivityScope; label: string }[] = [
	{ value: "workspace", label: "This workspace" },
	{ value: "everywhere", label: "Everywhere" },
];

const approvalGroupHeadingClassName =
	"m-0 flex min-w-0 items-center gap-2 wrap-anywhere px-4 pb-1 pt-3 text-kumo-subtle type-tedix-caption font-semibold";

export function ApprovalNotifications({
	conversationId = null,
	workspaceId = null,
}: {
	conversationId?: string | null;
	workspaceId?: string | null;
}) {
	const [open, setOpen] = useState(false);
	const needsYou = useNeedsYou();
	const count = needsYou.ready ? needsYou.count : 0;
	const [tab, setTab] = useState<ActivityTab>("review");
	const unread = useUnreadTotal();
	// Nothing to decide but something new: open on what is new.
	const openPanel = (next: boolean) => {
		if (next && count === 0 && unread > 0) setTab("unread");
		setOpen(next);
	};

	return (
		<PopoverRoot open={open} onOpenChange={openPanel}>
			<WithTooltip
				label={`Activity and approvals. ${WORK_COUNT_DEFINITIONS.approvals}`}
			>
				<PopoverTrigger
					render={
						<Button
							aria-label={`Activity and approvals: ${count === 0 ? "none" : needsYouLabel(count, needsYou.more)} need you${unread > 0 ? `, ${unread} unread notices` : ""}`}
							className="relative"
							size="icon-sm"
							variant={count > 0 ? "secondary" : "ghost"}
						>
							<ShieldCheck size={16} weight={count > 0 ? "bold" : "regular"} />
							{count > 0 ? (
								<Badge className="absolute -right-1 -top-1 h-4 min-w-4 justify-center rounded-full px-1 tabular-nums">
									{needsYouLabel(count, needsYou.more)}
								</Badge>
							) : unread > 0 ? (
								// Notices ask nothing of the person: a quiet dot, never a count.
								<span className="absolute -right-0.5 -top-0.5">
									<UnreadDot label="Unread notices" />
								</span>
							) : null}
						</Button>
					}
				/>
			</WithTooltip>
			<PopoverContent
				align="end"
				className="flex w-[min(28rem,calc(100vw-2rem))] max-h-[min(40rem,var(--available-height))] flex-col gap-0 overflow-hidden p-0"
				data-approvals-popover=""
				side="bottom"
			>
				<ActivityPanel
					conversationId={conversationId}
					heading={(summary) => (
						<>
							<PopoverTitle className="m-0 font-semibold text-kumo-default type-tedix-body">
								Activity and approvals
							</PopoverTitle>
							<PopoverDescription className="m-0 text-kumo-subtle type-tedix-label">
								{summary}
							</PopoverDescription>
						</>
					)}
					onClose={() => setOpen(false)}
					onTabChange={setTab}
					tab={tab}
					workspaceId={workspaceId}
				/>
			</PopoverContent>
		</PopoverRoot>
	);
}

/**
 * The panel's tabs and lists. Opened inside a workspace, Needs you and
 * History start on that workspace and can be switched to everywhere.
 */
function ActivityPanel({
	conversationId = null,
	workspaceId = null,
	tab,
	onTabChange,
	onClose,
	heading,
}: {
	conversationId?: string | null;
	workspaceId?: string | null;
	tab: ActivityTab;
	onTabChange: (tab: ActivityTab) => void;
	/** Close the panel after following a link out of it. */
	onClose: () => void;
	/** The title and the one-line summary, drawn by the surface that hosts the panel. */
	heading: (summary: string) => ReactNode;
}) {
	const [scope, setScope] = useState<ActivityScope>("workspace");
	const here = workspaceId !== null && scope === "workspace";
	const inbox = useApprovalInbox({
		conversationId,
		workspaceId: here ? workspaceId : null,
	});
	const { count } = inbox;
	const needsYou = useNeedsYou();
	const waitingInDecisions = needsYou.ready ? needsYou.count : 0;
	const unread = useUnreadTotal();
	const shown = inbox.workspace ?? {
		items: inbox.items,
		count,
		loading: inbox.loading,
	};
	const elsewhere = Math.max(0, count - shown.count);
	return (
		<>
			<Tabs
				className="flex min-h-0 flex-1 flex-col gap-0"
				onValueChange={(value) => onTabChange(value as ActivityTab)}
				value={tab}
			>
				<header className="z-10 grid min-w-0 grid-cols-[minmax(0,1fr)] shrink-0 gap-2 border-b border-kumo-hairline bg-kumo-base px-4 pt-3">
					<div className="grid min-w-0 gap-0.5">
						{heading(
							tab === "history"
								? "Review recent decisions and app actions."
								: tab === "unread"
									? "Updates you haven’t read."
									: tab === "auto"
										? "Manage rules for automatic approval."
										: tab === "workspace"
											? "Activity in this workspace."
											: shown.loading
												? "Checking for approval requests…"
												: waitingInDecisions > 0 && !here
													? `${needsYouLabel(waitingInDecisions, needsYou.more)} need you`
													: shown.count === 0
														? here
															? "No requests awaiting approval in this workspace."
															: "No requests awaiting approval."
														: `${shown.count} waiting for your decision${here ? " in this workspace" : ""}`,
						)}
					</div>
					<TabsList aria-label="Activity and approvals sections" variant="line">
						<TabsTrigger className="px-2!" value="review">
							Needs you
							{(here ? shown.count : waitingInDecisions) > 0 ? (
								<Badge className="ml-1.5 tabular-nums" variant="secondary">
									{here
										? shown.count > 99
											? "99+"
											: shown.count
										: needsYouLabel(waitingInDecisions, needsYou.more)}
								</Badge>
							) : null}
						</TabsTrigger>
						<TabsTrigger className="px-2!" value="unread">
							Unread
							<UnreadBadge className="ml-1.5" count={unread} label="unread" />
						</TabsTrigger>
						<TabsTrigger className="px-2!" value="auto">
							Automatic rules
						</TabsTrigger>
						<TabsTrigger className="px-2!" value="history">
							History
						</TabsTrigger>
						{workspaceId ? (
							<TabsTrigger className="px-2!" value="workspace">
								Workspace
							</TabsTrigger>
						) : null}
					</TabsList>
				</header>

				<TabsContent
					className="min-h-0 flex-1 overflow-y-auto overflow-x-clip overscroll-contain pb-2"
					value={tab}
				>
					{workspaceId && (tab === "review" || tab === "history") ? (
						<div className="flex min-w-0 flex-wrap items-center justify-between gap-2 px-4 pt-3">
							<SegmentedControl
								ariaLabel="Show activity from"
								className="sm:w-fit"
								compact
								onValueChange={setScope}
								options={ACTIVITY_SCOPES}
								value={scope}
							/>
							{here && tab === "review" && elsewhere > 0 ? (
								<Text as="span" role="label" tone="secondary">
									{elsewhere} more waiting elsewhere
								</Text>
							) : null}
						</div>
					) : null}
					{tab === "workspace" && workspaceId ? (
						<>
							<section
								aria-labelledby="workspace-applies-without-asking-title"
								className="grid min-w-0 gap-2 border-b border-kumo-hairline px-4 py-3"
								data-testid="workspace-applies-without-asking"
							>
								<Text
									as="h3"
									id="workspace-applies-without-asking-title"
									role="label"
								>
									What applies without asking
								</Text>
								<Text as="p" className="m-0" role="caption" tone="secondary">
									In Auto, new files and edits the agent makes to docs, sheets
									and slides here apply at once; undo them from the reply or
									from the file's version history. In the asking modes they are
									staged for your review on one card in the chat, and nothing
									changes until you accept. Removing content, deleting, sharing
									and anything outside this workspace always wait for you.
								</Text>
							</section>
							<WorkspaceActivity workspaceId={workspaceId} />
						</>
					) : tab === "unread" ? (
						<UnreadList onNavigate={onClose} />
					) : tab === "auto" ? (
						<ActivityAutoApproval canChange={inbox.canDecide} />
					) : tab === "history" ? (
						<ActivityHistory
							tediNames={inbox.tediNames}
							workspaceId={here ? workspaceId : null}
						/>
					) : shown.loading ? (
						<Text className="m-0 px-4 py-6" role="label" tone="secondary">
							Checking for pending decisions…
						</Text>
					) : shown.count === 0 && (here || waitingInDecisions === 0) ? (
						<Empty
							appearance="inline"
							className="px-4! py-6!"
							icon={
								<CheckCircle
									aria-hidden
									className="text-kumo-subtle"
									size={24}
								/>
							}
							title={
								here
									? "No approvals waiting in this workspace"
									: "No approvals waiting"
							}
							description={
								here
									? "When an agent needs your OK for something in this workspace, it waits here."
									: "When an agent needs your OK to change, send or pay for something, it waits here."
							}
						/>
					) : (
						<div className="grid grid-cols-[minmax(0,1fr)]">
							{!here && waitingInDecisions > 0 && (
								<Link
									href="/work?tab=needs-you"
									className="px-4 py-3"
									onClick={onClose}
								>
									Open Needs you (
									{needsYouLabel(waitingInDecisions, needsYou.more)} waiting)
								</Link>
							)}
							{!here && inbox.workStartPending.length > 0 && (
								<Link
									href="/work?tab=needs-you&type=approvals"
									className="px-4 py-3"
									onClick={onClose}
								>
									Review requests to start Work ({inbox.workStartPending.length}
									)
								</Link>
							)}
							{groupApprovalItems(shown.items).map((group) => (
								<section
									aria-label={`${group.label}: ${group.items.length} waiting`}
									className="border-b border-kumo-hairline last:border-b-0"
									key={group.label}
								>
									<h3 className={approvalGroupHeadingClassName}>
										{sanitizeUntrustedText(group.label)}
										<span className="shrink-0 tabular-nums font-normal">
											{group.items.length}
										</span>
									</h3>
									<ul className="m-0 grid grid-cols-[minmax(0,1fr)] list-none p-0 pb-1">
										{collapseIdenticalItems(group.items).map((row) => (
											<ApprovalRow
												busy={row.some((entry) => inbox.isPending(entry.key))}
												items={row}
												key={row[0]?.key}
												onDecide={(choice) => void inbox.decide(row, choice)}
												onNavigate={onClose}
												onRefresh={() => void inbox.refresh()}
											/>
										))}
									</ul>
								</section>
							))}
						</div>
					)}
				</TabsContent>
			</Tabs>

			{tab === "review" && inbox.outcome ? (
				<div className="px-4 py-2" role="status">
					<Text as="p" className="m-0" role="label">
						{sanitizeUntrustedText(inbox.outcome.message)}
					</Text>
				</div>
			) : null}
			{tab === "review" && inbox.error ? (
				<Text className="m-0 px-4 py-2" role="label" tone="error">
					The decision could not be recorded:{" "}
					{errorMessage(inbox.error, "Please try again")}
				</Text>
			) : null}
			<footer className="shrink-0 border-t border-kumo-hairline bg-kumo-base px-2 py-1.5">
				<Link
					className="flex min-h-9 w-full min-w-0 items-center justify-between rounded-md px-2 text-kumo-default type-tedix-control max-sm:min-h-11"
					href="/work?tab=needs-you&type=approvals"
					onClick={onClose}
					variant="collection"
				>
					Open the approvals page
					<CaretRight aria-hidden size={14} />
				</Link>
			</footer>
		</>
	);
}

function ApprovalRow({
	items,
	busy,
	onDecide,
	onNavigate,
	onRefresh,
}: {
	/** One request, or several identical ones decided together. */
	items: readonly ApprovalListItem[];
	busy: boolean;
	onDecide: (choice: ApprovalChoice) => void;
	/** Close the panel after following a link out of it. */
	onNavigate: () => void;
	/** Re-read the inbox; the Retry while a decision is being recorded. */
	onRefresh: () => void;
}) {
	const [expanded, setExpanded] = useState(false);
	const item = items[0]!;
	const repeats = items.length;
	// The soonest window is the one that matters: after it, a request expires.
	const expiresAt =
		items
			.map((entry) => entry.expiresAt)
			.filter((value): value is string => value !== null)
			.sort()[0] ?? null;
	const title = sanitizeUntrustedText(item.title);
	const recommended = item.recommendation === "approved" ? "Approve" : "Reject";
	return (
		<li className="grid min-w-0 gap-2 px-4 py-2.5">
			<Collapsible open={expanded} onOpenChange={setExpanded}>
				<div className="flex min-w-0 items-start gap-3">
					{item.tedi ? (
						<EntityAvatar
							className="mt-0.5 size-7"
							id={item.tedi.id}
							kind="tedi"
							name={item.tedi.name}
						/>
					) : (
						<IconFrame
							aria-hidden
							appearance="fill"
							size="sm"
							className="mt-0.5 size-7"
						>
							<Pulse size={14} />
						</IconFrame>
					)}
					<div className="grid min-w-0 flex-1 gap-1">
						<CollapsibleTrigger
							aria-label={`${title}. ${expanded ? "Hide" : "Show"} details`}
							className="group/disclosure min-h-0 items-start py-0.5 text-kumo-default"
						>
							<span className="line-clamp-2 min-w-0 flex-1 wrap-anywhere font-medium type-tedix-control">
								{title}
							</span>
							<CaretRight
								aria-hidden
								className="mt-1 shrink-0 text-kumo-subtle transition-transform group-data-[panel-open]/disclosure:rotate-90 motion-reduce:transition-none"
								size={12}
							/>
						</CollapsibleTrigger>
						<div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-kumo-subtle type-tedix-label">
							{item.chip.label !== "Needs you" ? (
								<Badge variant={item.chip.tone}>{item.chip.label}</Badge>
							) : null}
							{repeats > 1 ? (
								<Badge variant="outline">{repeats} identical</Badge>
							) : null}
							<span className="min-w-0 wrap-anywhere">
								{item.kind}
								{item.where ? ` in ${sanitizeUntrustedText(item.where)}` : ""}
							</span>
							{item.requestedAt ? (
								<time
									dateTime={item.requestedAt}
									title={`Asked ${absoluteTime(item.requestedAt)}`}
								>
									{relativeTime(item.requestedAt)}
								</time>
							) : null}
							{expiresAt ? (
								<time
									dateTime={expiresAt}
									title={`Expires ${absoluteTime(expiresAt)}`}
								>
									expires {relativeTime(expiresAt)}
								</time>
							) : null}
						</div>
					</div>
				</div>
				<CollapsibleContent>
					<Surface
						render={<dl />}
						className="m-0 mt-2 grid gap-1.5 p-3 type-tedix-label"
					>
						{[
							["What", [item.what, ...item.details].join(" · ")],
							["If you approve", item.ifApproved],
							["If you reject", item.ifRejected],
						].map(([label, text]) => (
							<div className="grid gap-0.5" key={label}>
								<dt className="text-kumo-subtle">{label}</dt>
								<dd className="m-0 text-kumo-default">{text}</dd>
							</div>
						))}
						{item.technical ? (
							<div className="grid gap-0.5">
								<dt className="text-kumo-subtle">Why it stopped</dt>
								<dd className="m-0 break-words font-mono text-kumo-default">
									{sanitizeUntrustedText(item.technical)}
								</dd>
							</div>
						) : null}
						<div className="pt-1">
							<Badge title={item.recommendationReason} variant="outline">
								Suggested: {recommended}
							</Badge>
						</div>
					</Surface>
				</CollapsibleContent>
			</Collapsible>
			{item.mcpReview ? (
				<div className="grid min-w-0 gap-1 sm:pl-10">
					<McpApprovalReview context={item.mcpReview} onNavigate={onNavigate} />
					<Link
						className="w-fit type-tedix-label"
						href={`/work?tab=needs-you&type=approvals&approval=${encodeURIComponent(item.key)}`}
						onClick={onNavigate}
					>
						Review full request
					</Link>
				</div>
			) : null}
			<MachineApprovalReview
				payload={
					item.raw && typeof item.raw === "object" && !Array.isArray(item.raw)
						? (item.raw as Record<string, unknown>).payload
						: null
				}
			/>
			{item.resolution ? (
				<Text
					as="p"
					className="m-0 sm:pl-10"
					data-approval-resolution={item.resolution.kind}
					role="label"
					tone="secondary"
				>
					{resolutionNote(item.resolution)}
				</Text>
			) : null}
			<div className="flex min-w-0 flex-wrap items-center gap-2 sm:pl-10">
				{item.resolution?.kind === "recording" ? (
					<Button
						disabled={busy}
						onClick={onRefresh}
						size="sm"
						variant="secondary"
					>
						Retry
					</Button>
				) : item.resolution?.kind === "finish" ? (
					<Button
						disabled={busy}
						icon={
							item.resolution.decision === "approve" ? (
								<Check size={14} />
							) : (
								<X size={14} />
							)
						}
						onClick={() =>
							onDecide(
								item.resolution?.kind === "finish" &&
									item.resolution.decision === "reject"
									? "rejected"
									: "approved",
							)
						}
						size="sm"
					>
						{item.resolution.decision === "approve"
							? "Finish approval"
							: "Finish rejection"}
					</Button>
				) : (
					<>
						<Button
							disabled={busy}
							icon={<Check size={14} />}
							onClick={() => onDecide("approved")}
							size="sm"
						>
							{repeats > 1 ? `Approve all ${repeats}` : "Approve"}
						</Button>
						<Button
							disabled={busy}
							icon={<X size={14} />}
							onClick={() => onDecide("rejected")}
							size="sm"
							variant="secondary"
						>
							{repeats > 1 ? `Reject all ${repeats}` : "Reject"}
						</Button>
					</>
				)}
				{item.conversationId ? (
					<Link
						className="inline-flex min-h-8 items-center gap-1.5 px-2 type-tedix-control max-sm:min-h-11"
						href={`/chat?conversation=${encodeURIComponent(item.conversationId)}`}
						onClick={onNavigate}
					>
						<ChatCircle aria-hidden size={14} />
						Ask the tedi
					</Link>
				) : null}
			</div>
		</li>
	);
}
