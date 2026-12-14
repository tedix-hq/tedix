import {
	useInfiniteQuery,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { defaultRunnerChecks } from "@tedix/api-contract/schemas/runner-policy";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { WorkItemListRowSchema } from "@tedix/api-contract/contracts/work-items";
import {
	WorkExecutorSchema,
	type WorkExecutor,
} from "@tedix/api-contract/schemas/work-execution";
import {
	WorkItemDispositionSchema,
	WorkItemKindSchema,
} from "@tedix/api-contract/schemas/work-item-fields";
import { type WorkItem } from "@tedix/api-contract/schemas/work-items";
import { FunnelSimple, MagnifyingGlass } from "@phosphor-icons/react";
import { type ReactNode, useEffect, useId, useMemo, useState } from "react";
import { z } from "zod";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import {
	DataTable,
	RowActionsMenu,
	type TableColumn,
} from "@/components/kumo/data-table";
import {
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuLinkItem,
	DropdownMenuRadioGroup,
	DropdownMenuRadioItem,
	DropdownMenuSeparator,
} from "@/components/kumo/dropdown-menu";
import { Label } from "@/components/kumo/label";
import { Link } from "@/components/kumo/link";
import { OsRouterLink } from "@/components/kumo/link-provider";
import { PageToolbar } from "@/components/kumo/page";
import { ListLayout } from "@/components/kumo/page-shell";
import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@/components/kumo/popover";
import { SearchInput } from "@/components/kumo/search-input";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { Text } from "@/components/kumo/text";
import { toast } from "@/components/kumo/toast";
import {
	WORK_EXECUTOR_LABELS,
	workExecutorLabel,
} from "@/components/work-dispatch-app";
import {
	dispositionVariant,
	workOwnerName,
} from "@/components/work-item-status";
import { useWorkPrincipalNames } from "@/components/work-operations-shared";
import { ListEmpty, ListState } from "@/components/list-state";
import { copyText } from "@/hooks/use-copy-text";
import { osApi } from "@/lib/api";
import { osQuery } from "@/lib/os-query-options";
import { projectListQueryOptions } from "@/lib/query-options/projects";
import {
	workItemPagesQueryOptions,
	workTriageQueryOptions,
} from "@/lib/query-options/work";
import { workNeedsYouInteractionsQueryOptions } from "@/lib/query-options/work-operations";
import { absoluteTime, relativeTime } from "@/lib/time";
import { useNow } from "@/lib/use-now";
import { formatAttemptCostUsd } from "@/lib/work-attempt-telemetry";
import { plainWorkText, workDate } from "@/lib/work-detail";
import { workStatusDetail } from "@/lib/work-display";
import {
	workListScopeFilters,
	type WorkHomeSearch,
} from "@/lib/work-home-search";
import { OS_COPY } from "@/shared/os-copy";

type WorkItemsFilters = Pick<
	WorkHomeSearch,
	| "status"
	| "project"
	| "kind"
	| "executor"
	| "readiness"
	| "waitingFor"
	| "q"
	| "priority"
	| "owner"
	| "goal"
	| "group"
>;
type WorkItemRow = Pick<
	WorkItem,
	| "id"
	| "title"
	| "disposition"
	| "priority"
	| "projectId"
	| "parentWorkItemId"
	| "accountableOwnerType"
	| "accountableOwnerId"
	| "dueDate"
	| "deadline"
	| "executorType"
	| "executorId"
	| "createdAt"
	| "updatedAt"
	| "workKind"
	| "version"
> &
	Partial<
		Pick<
			z.infer<typeof WorkItemListRowSchema>,
			| "acceptedAt"
			| "completedAt"
			| "startAt"
			| "dispatchState"
			| "metadata"
			| "reviewPolicy"
			| "handedInAt"
			| "reviewDueAt"
			| "reviewWorkItemId"
			| "reviewExecutorId"
			| "projectName"
			| "reviewRound"
			| "reviewerId"
			| "reviewerType"
			| "stewardId"
			| "stewardType"
			| "latestAttempt"
			| "activeAttempt"
			| "readiness"
			| "runCost"
		>
	>;

const PRIORITY_LABELS: Record<WorkItem["priority"], string> = {
	urgent: "Urgent",
	high: "High",
	normal: "Normal",
	low: "Low",
};
const PRIORITY_ORDER = Object.keys(PRIORITY_LABELS);

type ReadinessState = NonNullable<WorkItemRow["readiness"]>["state"];
/** What accepted Work that cannot start waits for; the reason line says why. */
const NOT_READY_LABELS: Partial<Record<ReadinessState, string>> = {
	evaluation_required: "Needs a decision before it can start",
	approval_blocked: "Waiting for approval",
	dependencies_blocked: "Waiting for another task",
	not_before: "Cannot start yet",
	landed_verifying: "Delivered, checking",
	already_running: "Work in progress",
};
const READINESS_FILTER_LABELS = {
	ready: "Ready to start",
	not_ready: "Cannot start yet",
} as const;
const ALL = "all";
const WAIT_LABELS = {
	capability: "Capability",
	person: "A person’s answer",
	start_date: "Start date",
	check: "Independent check",
	failure_limit: "Failure limit",
	other: "Other reason",
} satisfies Record<NonNullable<WorkItemsFilters["waitingFor"]>, string>;

const due = (item: WorkItemRow) => item.deadline || item.dueDate;

/** Urgent first; within one priority the nearest due date, undated last. */
function sortWorkItems<T extends WorkItemRow>(items: readonly T[]): T[] {
	return [...items].sort(
		(a, b) =>
			PRIORITY_ORDER.indexOf(a.priority) - PRIORITY_ORDER.indexOf(b.priority) ||
			Number(!due(a)) - Number(!due(b)) ||
			(due(a) ?? "").localeCompare(due(b) ?? "") ||
			b.createdAt.localeCompare(a.createdAt),
	);
}

function executorLabel(item: WorkItemRow): string {
	if (
		item.disposition === "accepted" &&
		item.executorType === null &&
		item.executorId === null
	)
		return "No one assigned";
	if (item.executorType === "human") return "Human";
	if (item.executorType === "tedi") return "Tedi";
	if (item.executorType === "team") return "Team";
	if (item.executorType === "organization") return "Organization";
	const executor = WorkExecutorSchema.safeParse(item.executorId);
	return executor.success ? workExecutorLabel(executor.data) : "Not set";
}

function nextWorkAction(
	item: WorkItemRow,
	owner: string,
	now: number,
	names?: Map<string, string>,
) {
	const last = item.latestAttempt;
	const rawPlan = item.metadata?.laneDispatch;
	const plan =
		rawPlan && typeof rawPlan === "object"
			? (rawPlan as { reason?: unknown; note?: unknown })
			: undefined;
	const reason = typeof plan?.reason === "string" ? plan.reason : undefined;
	const note = typeof plan?.note === "string" ? plan.note : undefined;
	const runner =
		item.executorType === "tedi"
			? workOwnerName("tedi", item.executorId, names)
			: executorLabel(item);
	const reviewer = item.reviewerId
		? workOwnerName(item.reviewerType, item.reviewerId, names)
		: item.stewardId
			? workOwnerName(item.stewardType, item.stewardId, names)
			: owner;
	const since = last?.finishedAt ?? item.acceptedAt;
	const missing = last?.delivery?.remaining;
	if (item.disposition === "proposed")
		return {
			label: "Review proposal",
			who: owner,
			since: item.createdAt,
			missing: null,
		};
	if (item.disposition !== "accepted") return null;
	if (item.handedInAt)
		return {
			label:
				item.reviewPolicy === "approval"
					? "Handed in · Awaiting approval"
					: "Handed in · Awaiting review",
			who:
				(item.reviewRound ?? 0) >
					(typeof item.metadata?.reviewMaxRounds === "number"
						? item.metadata.reviewMaxRounds
						: defaultRunnerChecks.maxRounds) &&
				(!item.reviewWorkItemId ||
					item.reviewWorkItemId !== item.metadata?.reviewExtraCheckId)
					? owner
					: item.reviewWorkItemId
						? item.reviewExecutorId
							? workOwnerName(null, item.reviewExecutorId, names)
							: "Independent reviewer"
						: reviewer,
			since: item.handedInAt,
			missing: item.reviewDueAt ? `Due ${workDate(item.reviewDueAt)}` : null,
		};
	if (last?.outcome === "waiting_on_user")
		return {
			label: "Reply to the Work request",
			who: owner,
			since,
			missing: note ?? "Response to the open request",
		};
	if (item.activeAttempt) {
		const holder = item.activeAttempt;
		const harness = WorkExecutorSchema.safeParse(
			holder.agentSession?.split(":", 1)[0],
		);
		return {
			label: "Work in progress",
			who: harness.success
				? workExecutorLabel(harness.data)
				: holder.executorType === "tedi"
					? workOwnerName("tedi", holder.executorId, names)
					: runner,
			since: holder.startedAt,
			missing: null,
		};
	}
	// Readiness is the check runners make; only Work it passes can start.
	const readiness = item.readiness;
	if (readiness && !readiness.ready)
		return {
			label: NOT_READY_LABELS[readiness.state] ?? "Cannot start yet",
			who: reviewer,
			since,
			missing: readiness.reason,
		};
	if (!readiness && item.dispatchState === "held")
		return {
			label:
				last?.outcome === "landed_unverified"
					? "Unblock verification"
					: "Review why it stopped",
			who: reviewer,
			since,
			missing:
				note ??
				missing ??
				(reason ? workStatusDetail(reason) : "Check the hold on the Work item"),
		};
	const feedback = item.metadata?.handInFeedback;
	if (isRecord(feedback) && (!last || feedback.attemptId === last.attemptId))
		return {
			label: "Sent back for changes",
			who: item.executorId ? runner : owner,
			since: typeof feedback.at === "string" ? feedback.at : since,
			missing: typeof feedback.reason === "string" ? feedback.reason : null,
		};
	if (last?.outcome === "landed_unverified")
		return {
			label: "Delivered, checking",
			who: "Tedix",
			since: last?.delivery?.landedAt ?? since,
			missing: missing ?? "Verification of the accepted outcome",
		};
	if (last?.outcome === "succeeded")
		return {
			label: last.delivery?.verifiedAt
				? "Close verified work"
				: "Review result for closeout",
			who: reviewer,
			since: last.delivery?.verifiedAt ?? since,
			missing: last.delivery?.verifiedAt
				? null
				: "Confirmation that the accepted outcome was met",
		};
	if (item.startAt && Date.parse(item.startAt) > now)
		return {
			label: "Wait for scheduled start",
			who: item.executorId ? runner : owner,
			since: item.acceptedAt,
			missing: null,
		};
	if (last?.outcome)
		return {
			label: "Review the last run",
			who: item.executorId ? runner : owner,
			since,
			missing: missing ?? "A result that meets the acceptance criteria",
		};
	return {
		label: readiness?.ready
			? "Ready to start"
			: item.executorId
				? "Pick up work"
				: "Choose who should do this task",
		who: item.executorId ? runner : owner,
		since,
		missing: null,
	};
}

function FilterSelect<T extends string>({
	label,
	value,
	options,
	onChange,
	className,
	showLabel = false,
	anyLabel,
}: {
	label: string;
	value: T | undefined;
	options: Record<T, string>;
	onChange: (value: T | undefined) => void;
	className?: string;
	/** A visible label above the control; the toolbar row relies on aria-label. */
	showLabel?: boolean;
	anyLabel?: string;
}) {
	const id = useId();
	const items = { [ALL]: anyLabel ?? `Any ${label.toLowerCase()}`, ...options };
	const select = (
		<Select
			value={value ?? ALL}
			items={items}
			onValueChange={(next) =>
				onChange(!next || next === ALL ? undefined : (next as T))
			}
		>
			<SelectTrigger
				id={id}
				aria-label={showLabel ? undefined : label}
				className={className ?? "w-full"}
			>
				<SelectValue />
			</SelectTrigger>
			<SelectContent>
				{Object.entries<string>(items).map(([key, text]) => (
					<SelectItem key={key} value={key}>
						{text}
					</SelectItem>
				))}
			</SelectContent>
		</Select>
	);
	if (!showLabel) return select;
	return (
		<div className="grid min-w-0 gap-1">
			<Label htmlFor={id}>{label}</Label>
			{select}
		</div>
	);
}

/** The epic is the parent Work Item; its title comes from the loaded rows. */
function parentOf(item: WorkItemRow, items: readonly WorkItemRow[]) {
	if (!item.parentWorkItemId) return null;
	const parent = items.find((row) => row.id === item.parentWorkItemId);
	return { id: item.parentWorkItemId, title: parent?.title };
}

/**
 * What the item's finished runs cost. Unknown cost is never shown as $0; a
 * total that leaves out runs without a reported cost says it is a floor.
 */
function runCostLabel(cost: WorkItemRow["runCost"]): {
	text: string;
	title: string;
} {
	if (!cost || cost.runs === 0)
		return { text: "—", title: "No finished runs yet" };
	const amount = cost.usd === null ? null : formatAttemptCostUsd(cost.usd);
	const runs = `Estimated across ${cost.runs} finished ${cost.runs === 1 ? "run" : "runs"}`;
	if (!amount)
		return { text: "Unknown", title: `${runs}; none reported a cost` };
	return cost.unreported > 0
		? {
				text: `≥ ${amount}`,
				title: `${runs}; ${cost.unreported} reported no cost`,
			}
		: { text: amount, title: runs };
}

const updatedAt = (item: WorkItemRow) => item.updatedAt ?? item.createdAt;
const workItemHref = (id: string) => `/work/items/${id}`;
const isOpen = (item: WorkItemRow) =>
	item.disposition === "proposed" || item.disposition === "accepted";

type RowContext = {
	items: readonly WorkItemRow[];
	principalNames?: Map<string, string>;
	now: number;
	planned: boolean;
	requests: Map<string, string>;
	capabilityLinks?: Record<string, string>;
};

function WaitingFor({
	item,
	context,
}: {
	item: WorkItemRow;
	context: RowContext;
}) {
	const wait = item.readiness;
	if (!wait || wait.ready) return <>—</>;
	const detail = wait.reason ?? "Reason unavailable";
	let label = plainWorkText(detail);
	let href: string | undefined;
	switch (wait.waitingFor) {
		case "capability": {
			const block = item.metadata?.runBlock;
			label =
				isRecord(block) &&
				block.version === item.version &&
				block.detail === detail &&
				typeof block.capability === "string"
					? block.capability
					: detail
							.replace(
								/^(?:Waiting for an executor with |Missing capability )/i,
								"",
							)
							.replace(/ \(runner wrote:.*$/s, "")
							.replace(/\. Update the Work when the blocker clears\.$/, "");
			if (
				context.capabilityLinks &&
				Object.hasOwn(context.capabilityLinks, label)
			)
				href = context.capabilityLinks[label];
			break;
		}
		case "person": {
			label = WAIT_LABELS.person;
			break;
		}
		case "start_date": {
			const date =
				/^(?:Waits for its start date, |Waiting until )(\S+?)\.(?:\s|$)/.exec(
					detail,
				)?.[1] ?? item.startAt;
			if (date) label = workDate(date, true);
			break;
		}
		case "check":
			label = WAIT_LABELS.check;
			if (item.reviewWorkItemId) href = workItemHref(item.reviewWorkItemId);
			break;
		case "failure_limit":
			label = "Failure limit reached";
			break;
	}
	const request = context.requests.get(item.id);
	if (!href && request) href = `/work/interactions/${request}`;
	return (
		<span className="line-clamp-2 break-words" title={detail}>
			{href ? <Link href={href}>{label}</Link> : label}
		</span>
	);
}

function rowFacts(item: WorkItemRow, context: RowContext) {
	const owner = workOwnerName(
		item.accountableOwnerType,
		item.accountableOwnerId,
		context.principalNames,
	);
	return {
		owner,
		executor: executorLabel(item),
		next: nextWorkAction(item, owner, context.now, context.principalNames),
		project: item.projectId ? (item.projectName ?? "Open project") : null,
		parent: parentOf(item, context.items),
		cost: runCostLabel(item.runCost),
	};
}

function StatusCell({ item, next }: { item: WorkItemRow; next: ReactNode }) {
	return (
		<span className="grid min-w-0 justify-items-start gap-1">
			<Badge variant={dispositionVariant(item.disposition)}>
				{OS_COPY.work.dispositions[item.disposition]}
			</Badge>
			{next ? (
				<Text
					as="span"
					role="label"
					tone="secondary"
					className="line-clamp-2 break-words"
				>
					{next}
				</Text>
			) : null}
		</span>
	);
}

function UpdatedTime({ item }: { item: WorkItemRow }) {
	const at = updatedAt(item);
	return (
		<time dateTime={at} title={absoluteTime(at)}>
			{relativeTime(at)}
		</time>
	);
}

function workColumns(context: RowContext): TableColumn<WorkItemRow>[] {
	return [
		{
			header: "Title",
			cellClassName: "whitespace-normal",
			accessor: (item) => (
				<span className="grid min-w-0 gap-0.5">
					<Link
						href={workItemHref(item.id)}
						className="min-w-0 font-medium text-kumo-strong"
					>
						<span className="line-clamp-2 break-words">
							{plainWorkText(item.title)}
						</span>
					</Link>
					<Text as="span" role="label" tone="secondary">
						{OS_COPY.work.kinds[item.workKind]} ·{" "}
						{PRIORITY_LABELS[item.priority]}
					</Text>
				</span>
			),
		},
		{
			header: OS_COPY.work.status,
			width: "12rem",
			cellClassName: "whitespace-normal",
			accessor: (item) => (
				<StatusCell item={item} next={rowFacts(item, context).next?.label} />
			),
		},
		...(context.planned
			? [
					{
						header: "Waiting for",
						width: "12rem",
						cellClassName: "whitespace-normal",
						accessor: (item: WorkItemRow) => (
							<WaitingFor item={item} context={context} />
						),
					},
				]
			: []),
		{
			header: "Owner / runs on",
			width: "11rem",
			cellClassName: "whitespace-normal",
			accessor: (item) => {
				const facts = rowFacts(item, context);
				return (
					<span className="grid min-w-0 gap-0.5">
						<span className="truncate" title={facts.owner}>
							{facts.owner}
						</span>
						<Text as="span" role="label" tone="secondary" className="truncate">
							{facts.executor}
						</Text>
					</span>
				);
			},
		},
		{
			header: OS_COPY.work.project,
			width: "12rem",
			cellClassName: "whitespace-normal",
			accessor: (item) => {
				const facts = rowFacts(item, context);
				return (
					<span className="grid min-w-0 gap-0.5">
						{item.projectId ? (
							<Link
								href={`/work/projects/${item.projectId}`}
								className="truncate"
							>
								{facts.project}
							</Link>
						) : (
							<Text as="span" tone="secondary">
								{OS_COPY.work.noProject}
							</Text>
						)}
						{facts.parent ? (
							<Link
								href={workItemHref(facts.parent.id)}
								className="truncate text-kumo-subtle type-tedix-label"
							>
								{facts.parent.title
									? plainWorkText(facts.parent.title)
									: "Parent item"}
							</Link>
						) : null}
					</span>
				);
			},
		},
		{
			header: "Updated",
			width: "8rem",
			cellClassName: "text-kumo-subtle tabular-nums",
			accessor: (item) => <UpdatedTime item={item} />,
		},
		{
			header: "Cost",
			width: "6.5rem",
			align: "right",
			cellClassName: "text-kumo-subtle tabular-nums",
			accessor: (item) => {
				const cost = rowFacts(item, context).cost;
				return <span title={cost.title}>{cost.text}</span>;
			},
		},
	];
}

/** Row actions: open, copy the link, change priority and cancel open Work. */
function WorkRowActions({
	item,
	onPriority,
	onCancel,
}: {
	item: WorkItemRow;
	onPriority: (item: WorkItemRow, priority: WorkItem["priority"]) => void;
	onCancel: (item: WorkItemRow) => void;
}) {
	return (
		<>
			<DropdownMenuLinkItem
				render={
					<OsRouterLink
						to="/work/items/$workItemId"
						params={{ workItemId: item.id }}
					/>
				}
			>
				Open
			</DropdownMenuLinkItem>
			<DropdownMenuItem
				onClick={async () => {
					if (
						await copyText(`${window.location.origin}${workItemHref(item.id)}`)
					)
						toast.success("Link copied");
					else toast.warning("Copy it by hand; the clipboard is blocked");
				}}
			>
				{OS_COPY.work.copyLink}
			</DropdownMenuItem>
			{isOpen(item) ? (
				<>
					<DropdownMenuSeparator />
					<DropdownMenuLabel>Change priority</DropdownMenuLabel>
					<DropdownMenuRadioGroup
						value={item.priority}
						onValueChange={(value) => {
							if (value !== item.priority)
								onPriority(item, value as WorkItem["priority"]);
						}}
					>
						{(Object.keys(PRIORITY_LABELS) as WorkItem["priority"][]).map(
							(priority) => (
								<DropdownMenuRadioItem key={priority} value={priority}>
									{PRIORITY_LABELS[priority]}
								</DropdownMenuRadioItem>
							),
						)}
					</DropdownMenuRadioGroup>
					<DropdownMenuSeparator />
					<DropdownMenuItem variant="danger" onClick={() => onCancel(item)}>
						Cancel Work Item…
					</DropdownMenuItem>
				</>
			) : null}
		</>
	);
}

function WorkRow({
	item,
	context,
	actions,
}: {
	item: WorkItemRow;
	context: RowContext;
	actions: ReactNode;
}) {
	const facts = rowFacts(item, context);
	const title = plainWorkText(item.title);
	return (
		<li className="flex min-w-0 items-start">
			<div className="min-w-0 flex-1">
				<Link
					variant="collection"
					href={workItemHref(item.id)}
					className="flex min-h-16 w-full min-w-0 flex-1 items-start py-3 ps-4 pe-2"
				>
					<span className="grid min-w-0 flex-1 gap-1">
						<Text
							as="strong"
							role="body"
							weight="medium"
							className="line-clamp-2 break-words"
						>
							{title}
						</Text>
						<span className="flex min-w-0 flex-wrap items-center gap-2">
							<Badge variant={dispositionVariant(item.disposition)}>
								{OS_COPY.work.dispositions[item.disposition]}
							</Badge>
							{facts.next ? (
								<Text as="span" role="label" tone="secondary">
									{facts.next.label}
								</Text>
							) : null}
						</span>
						<Text as="span" role="label" tone="secondary" className="truncate">
							{facts.owner} · {facts.project ?? OS_COPY.work.noProject} ·{" "}
							<UpdatedTime item={item} />
							{facts.cost.text !== "—" ? ` · ${facts.cost.text}` : ""}
						</Text>
					</span>
				</Link>
				{context.planned && item.readiness && !item.readiness.ready && (
					<div className="px-4 pb-2 type-tedix-label">
						Waiting for: <WaitingFor item={item} context={context} />
					</div>
				)}
			</div>
			<span className="shrink-0 pe-2 pt-3">
				<RowActionsMenu label={`Actions for ${title}`}>
					{actions}
				</RowActionsMenu>
			</span>
		</li>
	);
}

function WorkTable({
	items,
	principalNames,
	planned,
	capabilityLinks,
}: {
	items: readonly WorkItemRow[];
	principalNames?: Map<string, string>;
	planned: boolean;
	capabilityLinks?: Record<string, string>;
}) {
	const now = useNow(
		items.some((item) => item.disposition === "accepted"),
		60_000,
	);
	const client = useQueryClient();
	const refresh = () =>
		client.invalidateQueries({ queryKey: osQuery.workItems.key() });
	const priority = useMutation({
		mutationFn: ({
			item,
			value,
		}: {
			item: WorkItemRow;
			value: WorkItem["priority"];
		}) =>
			osApi.workItems.updateSpecification({
				id: item.id,
				expectedWorkItemVersion: item.version,
				priority: value,
			}),
		onSuccess: (_result, { value }) => {
			toast.success(`Priority set to ${PRIORITY_LABELS[value].toLowerCase()}`);
			return refresh();
		},
		onError: (error) =>
			toast.error(
				error instanceof Error ? error.message : "Priority was not changed",
			),
	});
	const [cancelling, setCancelling] = useState<WorkItemRow | null>(null);
	const [confirmOpen, setConfirmOpen] = useState(false);
	const cancel = useMutation({
		mutationFn: (item: WorkItemRow) =>
			osApi.workItems.cancel({ id: item.id, reason: "Cancelled from Work" }),
		onSuccess: async () => {
			setConfirmOpen(false);
			toast.success("Work Item cancelled");
			await refresh();
		},
	});
	const inbox = useQuery({
		...workNeedsYouInteractionsQueryOptions(),
		enabled:
			planned &&
			items.some(
				(item) =>
					item.readiness?.waitingFor === "person" ||
					item.readiness?.waitingFor === "capability",
			),
	});
	const requests = new Map<string, string>();
	const waitingItems = new Map(items.map((item) => [item.id, item]));
	for (const { request, effectiveState } of inbox.data?.data ?? []) {
		if (effectiveState !== "open" || !request.workItemId) continue;
		const item = waitingItems.get(request.workItemId);
		if (!item || requests.has(item.id)) continue;
		const block = item.metadata?.runBlock;
		const matchesRunBlock =
			isRecord(block) &&
			block.version === item.version &&
			block.interactionId === request.id &&
			block.kind === item.readiness?.waitingFor;
		const matchesQuestion =
			item.readiness?.waitingFor === "person" &&
			request.requestedFromType === "user" &&
			["question", "input", "handoff"].includes(request.kind) &&
			request.metadata.source !== "work-run-block" &&
			request.metadata.source !== "lane-failure-limit";
		if (matchesRunBlock || matchesQuestion) requests.set(item.id, request.id);
	}
	const context: RowContext = {
		items,
		principalNames,
		now,
		planned,
		requests,
		capabilityLinks,
	};
	const actions = (item: WorkItemRow) => (
		<WorkRowActions
			item={item}
			onPriority={(row, value) => priority.mutate({ item: row, value })}
			onCancel={(row) => {
				cancel.reset();
				setCancelling(row);
				setConfirmOpen(true);
			}}
		/>
	);
	return (
		<>
			<DataTable
				data={[...items]}
				columns={workColumns(context)}
				rowKey="id"
				scrollLabel="Work Items"
				tableClassName={
					planned ? "table-fixed min-w-[72rem]" : "table-fixed min-w-[60rem]"
				}
				rowActions={actions}
				rowActionsLabel={(item) => `Actions for ${plainWorkText(item.title)}`}
				collectionItem={(item) => (
					<WorkRow item={item} context={context} actions={actions(item)} />
				)}
				collectionLabel="Work Items"
			/>
			<ConfirmDialog
				open={confirmOpen}
				onOpenChange={setConfirmOpen}
				title="Cancel this Work Item?"
				description={
					cancelling
						? `“${plainWorkText(cancelling.title)}” stops and leaves the open list. Its runs and history stay on the record.`
						: ""
				}
				confirmLabel="Cancel Work Item"
				pendingLabel="Cancelling…"
				retryLabel="Try again"
				cancelLabel="Keep it"
				destructive
				isPending={cancel.isPending}
				error={cancel.error}
				onConfirm={() => cancelling && cancel.mutate(cancelling)}
			/>
		</>
	);
}

/**
 * What the list asks the server for. Without a status filter it leaves out
 * proposed Work Items: they wait in Needs you until someone accepts them.
 */
function allWorkQuery(filters: WorkItemsFilters) {
	return {
		...workListScopeFilters(filters),
		...(filters.status === undefined
			? { excludeDisposition: "proposed" as const }
			: {}),
		...(filters.status && filters.status !== "open"
			? { disposition: filters.status }
			: {}),
		...(filters.kind ? { workKind: filters.kind } : {}),
		executor: filters.executor,
		...(filters.readiness ? { readiness: filters.readiness } : {}),
		...(filters.waitingFor ? { waitingFor: filters.waitingFor } : {}),
		...(titleText(filters) ? { titleContains: titleText(filters) } : {}),
		...(filters.priority ? { priority: filters.priority } : {}),
		...(filters.owner ? { accountableOwnerId: filters.owner } : {}),
	};
}

/** Title text filters server-side from 2 characters; one character is too broad. */
function titleText(filters: Pick<WorkItemsFilters, "q">): string | undefined {
	const text = filters.q?.trim();
	return text && text.length >= 2 ? text : undefined;
}

/** The title box keeps what was typed and writes the URL once typing pauses. */
function TitleSearch({
	value,
	onChange,
}: {
	value: string | undefined;
	onChange: (q: string | undefined) => void;
}) {
	const [text, setText] = useState(value ?? "");
	useEffect(() => setText(value ?? ""), [value]);
	useEffect(() => {
		const next = text.trim() || undefined;
		if (next === (value?.trim() || undefined)) return;
		const timer = setTimeout(() => onChange(next), 300);
		return () => clearTimeout(timer);
	}, [text, value, onChange]);
	return (
		<SearchInput
			aria-label={OS_COPY.work.searchTitle}
			placeholder={OS_COPY.work.searchTitlePlaceholder}
			maxLength={200}
			containerClassName="w-full"
			value={text}
			onChange={(event) => setText(event.target.value)}
		/>
	);
}

/** "2 ready to start · 119 cannot start yet", from the check runners use. */
export function readinessSummary(counts: {
	ready: number;
	notReady: number;
	truncated: boolean;
}): string {
	return `${counts.ready} ready to start · ${counts.notReady} cannot start yet${counts.truncated ? " (first 500 checked)" : ""}`;
}

/** Proposals waiting in triage: in one project's queue, or in every queue. */
function triageCount(
	triage:
		| { pagination: { total: number }; queues: readonly { count: number }[] }
		| undefined,
	project: string | undefined,
): number {
	if (!triage) return 0;
	return project
		? triage.pagination.total
		: triage.queues.reduce((sum, queue) => sum + queue.count, 0);
}

/** How many proposals the default list leaves out, with the way to them. */
function TriageLink({ count, project }: { count: number; project?: string }) {
	if (!count) return null;
	const search = new URLSearchParams({ tab: "needs-you", type: "proposed" });
	if (project) search.set("project", project);
	return (
		<Link href={`/work?${search}`}>
			{count} proposed {count === 1 ? "task waits" : "tasks wait"} for a
			decision
		</Link>
	);
}

const DONE_STATUSES = ["completed", "cancelled"] as const;
const KIND_LABELS = Object.fromEntries(
	WorkItemKindSchema.options.map((kind) => [kind, OS_COPY.work.kinds[kind]]),
) as Record<WorkItem["workKind"], string>;

/** Project and kind filters, shared by the Work page toolbar. */
export function WorkProjectKindFilters({
	project,
	kind,
	onChange,
}: {
	project: string | undefined;
	kind: WorkItem["workKind"] | undefined;
	onChange: (next: {
		project: string | undefined;
		kind: WorkItem["workKind"] | undefined;
	}) => void;
}) {
	const projects = useQuery(projectListQueryOptions(100));
	const projectNames = Object.fromEntries(
		(projects.data?.data ?? []).map((row) => [row.id, row.name]),
	);
	return (
		<>
			<FilterSelect
				label={OS_COPY.work.project}
				value={project}
				options={projectNames}
				className="w-full lg:w-40"
				onChange={(next) => onChange({ project: next, kind })}
			/>
			<FilterSelect
				label="Kind"
				value={kind}
				options={KIND_LABELS}
				className="w-full lg:w-40"
				onChange={(next) => onChange({ project, kind: next })}
			/>
		</>
	);
}

/** The less common filters, behind one button that counts the active ones. */
function MoreFilters({
	filters,
	done,
	statuses,
	owners,
	change,
}: {
	filters: WorkItemsFilters;
	done: boolean;
	statuses: readonly WorkItem["disposition"][];
	owners: Record<string, string>;
	change: (next: Partial<WorkItemsFilters>) => void;
}) {
	const [open, setOpen] = useState(false);
	const active = [
		done ? filters.status === "cancelled" : filters.status,
		filters.priority,
		filters.owner,
		filters.executor,
		done ? undefined : filters.group,
		done ? undefined : filters.readiness,
		done ? undefined : filters.waitingFor,
	].filter(Boolean).length;
	return (
		<Popover open={open} onOpenChange={setOpen}>
			<PopoverTrigger
				render={
					<Button
						variant={active ? "secondary" : "outline"}
						className="max-lg:col-span-2 max-lg:w-full"
					/>
				}
			>
				<FunnelSimple aria-hidden size={14} />
				{active ? `Filters (${active})` : "Filters"}
			</PopoverTrigger>
			<PopoverContent align="end" className="grid w-72 gap-3 p-3">
				<FilterSelect
					showLabel
					label={OS_COPY.work.status}
					value={filters.status}
					options={
						{
							...(done ? {} : { open: "Open" }),
							...Object.fromEntries(
								statuses.map((status) => [
									status,
									OS_COPY.work.dispositions[status],
								]),
							),
						} as Record<NonNullable<WorkItemsFilters["status"]>, string>
					}
					onChange={(status) => change({ status })}
				/>
				{done ? null : (
					<FilterSelect
						showLabel
						label="Work group"
						value={filters.group}
						options={{
							none: "No work group",
							...(filters.group && filters.group !== "none"
								? { [filters.group]: "Selected work group" }
								: {}),
						}}
						onChange={(group) => change({ group })}
					/>
				)}
				<FilterSelect
					showLabel
					label="Priority"
					value={filters.priority}
					options={PRIORITY_LABELS}
					onChange={(priority) => change({ priority })}
				/>
				<FilterSelect
					showLabel
					label={OS_COPY.work.owner}
					value={filters.owner}
					options={owners}
					onChange={(owner) => change({ owner })}
				/>
				<FilterSelect<WorkExecutor>
					showLabel
					label="Done by"
					value={filters.executor}
					options={WORK_EXECUTOR_LABELS}
					onChange={(executor) => change({ executor })}
				/>
				{done ? null : (
					<FilterSelect
						showLabel
						label="Can start"
						value={filters.readiness}
						options={READINESS_FILTER_LABELS}
						onChange={(readiness) =>
							change({
								readiness,
								...(readiness === "ready" ? { waitingFor: undefined } : {}),
							})
						}
					/>
				)}
				{!done && (
					<FilterSelect
						showLabel
						label="Waiting for"
						anyLabel="Any reason"
						value={filters.waitingFor}
						options={WAIT_LABELS}
						onChange={(waitingFor) =>
							change({
								waitingFor,
								...(waitingFor && filters.readiness === "ready"
									? { readiness: undefined }
									: {}),
							})
						}
					/>
				)}
			</PopoverContent>
		</Popover>
	);
}

export type PlannedWorkNavigation = {
	filters: WorkItemsFilters;
	onFiltersChange: (filters: WorkItemsFilters) => void;
	toolbarLead?: ReactNode;
};

// An organization can link named capabilities to their setup or reference page.
const capabilityLinksSchema = z.record(
	z.string(),
	z.string().regex(/^\/(?!\/)[^\s\\]*$/),
);

export function PlannedWorkApp({
	navigation,
	config,
}: {
	navigation?: PlannedWorkNavigation;
	config?: Record<string, unknown>;
}) {
	const [filters, setFilters] = useState<WorkItemsFilters>({});
	const links = capabilityLinksSchema.safeParse(config?.capabilityLinks).data;
	return (
		<WorkItemsView
			{...(navigation ?? { filters, onFiltersChange: setFilters })}
			capabilityLinks={links}
		/>
	);
}

/**
 * The Work list as an operational table: accepted, completed and cancelled
 * Work Items with title, status, owner and executor, project, last update and
 * run cost, filtered in the URL. Proposed ones wait in Needs you unless the
 * status filter asks for them. With `done` it keeps finished Work Items,
 * completed unless the filter asks for cancelled ones.
 */
export function WorkItemsView({
	filters: requested,
	onFiltersChange,
	done = false,
	toolbarLead,
	capabilityLinks,
}: {
	filters: WorkItemsFilters;
	onFiltersChange: (filters: WorkItemsFilters) => void;
	done?: boolean;
	/** The page's segmented filter, first in the one toolbar. */
	toolbarLead?: ReactNode;
	capabilityLinks?: Record<string, string>;
}) {
	const filters = done
		? {
				...requested,
				group: undefined,
				waitingFor: undefined,
				status:
					requested.status === "cancelled"
						? ("cancelled" as const)
						: ("completed" as const),
			}
		: requested;
	const pages = useInfiniteQuery(
		workItemPagesQueryOptions({
			...allWorkQuery(filters),
			includeCost: true,
			...(done ? {} : { includeReadiness: true, includeWaitingFor: true }),
		}),
	);
	const readinessCounts = done
		? undefined
		: pages.data?.pages[0]?.readinessCounts;
	const showTriage =
		!done && !filters.status && !filters.group && !filters.goal;
	const triage = useQuery({
		...workTriageQueryOptions(filters.project),
		enabled: showTriage,
	});
	const inTriage = showTriage ? triageCount(triage.data, filters.project) : 0;
	const loaded = useMemo(
		() => (pages.data?.pages ?? []).flatMap((page) => page.data),
		[pages.data],
	);
	const items = useMemo(
		() => (done ? loaded : sortWorkItems(loaded)),
		[done, loaded],
	);
	const principalNames = useWorkPrincipalNames(loaded[0]?.orgId);
	const total = pages.data?.pages[0]?.pagination.total ?? 0;
	const change = (next: Partial<WorkItemsFilters>) =>
		onFiltersChange({
			status: requested.status,
			project: filters.project,
			group: filters.group,
			goal: filters.goal,
			kind: filters.kind,
			executor: filters.executor,
			readiness: filters.readiness,
			waitingFor: filters.waitingFor,
			q: filters.q,
			priority: filters.priority,
			owner: filters.owner,
			...next,
		});
	const owners = useMemo(() => {
		const ids = new Set(loaded.map((item) => item.accountableOwnerId));
		if (filters.owner) ids.add(filters.owner);
		const byId = new Map<string, string>();
		for (const item of loaded)
			if (item.accountableOwnerId)
				byId.set(
					item.accountableOwnerId,
					workOwnerName(
						item.accountableOwnerType,
						item.accountableOwnerId,
						principalNames,
					),
				);
		return Object.fromEntries(
			[...ids]
				.filter((owner): owner is string => Boolean(owner))
				.map((owner) => [
					owner,
					byId.get(owner) ?? workOwnerName(null, owner, principalNames),
				]),
		);
	}, [loaded, filters.owner, principalNames]);
	const statuses = done ? DONE_STATUSES : WorkItemDispositionSchema.options;
	const filtered = Boolean(
		(done ? filters.status === "cancelled" : filters.status) ||
		titleText(filters) ||
		filters.priority ||
		filters.owner ||
		filters.project ||
		filters.kind ||
		filters.goal ||
		filters.group ||
		filters.executor ||
		filters.readiness ||
		filters.waitingFor,
	);
	const summary = [
		pages.hasNextPage
			? `Showing ${items.length} of ${total}`
			: `${total} ${total === 1 ? "Work Item" : "Work Items"}`,
		readinessCounts ? readinessSummary(readinessCounts) : null,
	]
		.filter(Boolean)
		.join(" · ");
	return (
		<ListLayout
			toolbarProps={{
				"aria-label": "Work filters",
				className: "flex flex-wrap items-center justify-between gap-2",
			}}
			filters={toolbarLead}
			toolbar={
				<div className="grid w-full grid-cols-2 items-center gap-2 lg:ms-auto lg:flex lg:w-auto">
					<div className="col-span-2 min-w-0 lg:w-52">
						<TitleSearch value={filters.q} onChange={(q) => change({ q })} />
					</div>
					<WorkProjectKindFilters
						project={filters.project}
						kind={filters.kind}
						onChange={(next) => change(next)}
					/>
					<MoreFilters
						filters={filters}
						done={done}
						statuses={statuses}
						owners={owners}
						change={change}
					/>
				</div>
			}
		>
			<ListState
				query={pages}
				label="Work Items"
				rows={8}
				rowClassName="h-12"
				isEmpty={!items.length}
				empty={
					filtered ? (
						<ListEmpty
							icon={<MagnifyingGlass size={20} />}
							title={OS_COPY.work.noMatch}
							description="Try another title, project or kind."
							action={
								<Button variant="outline" onClick={() => onFiltersChange({})}>
									Clear filters
								</Button>
							}
						/>
					) : (
						<ListEmpty
							title={done ? "No finished Work Items yet" : "No Work Items yet"}
							description={
								done
									? "Work Items appear here once they are completed or cancelled."
									: "Ask an agent in a workspace chat to plan work. Accepted Work Items appear here."
							}
						/>
					)
				}
			>
				<WorkTable
					items={items}
					principalNames={principalNames}
					planned={!done}
					capabilityLinks={capabilityLinks}
				/>
				<PageToolbar appearance="inline">
					<Text tone="secondary" aria-live="polite">
						{summary}
						{inTriage ? " · " : ""}
						{inTriage ? (
							<TriageLink count={inTriage} project={filters.project} />
						) : null}
					</Text>
					{filters.goal ? (
						<Button
							variant="ghost"
							size="sm"
							onClick={() => change({ goal: undefined })}
						>
							Clear goal filter
						</Button>
					) : null}
					{pages.hasNextPage ? (
						<Button
							variant="outline"
							onClick={() => void pages.fetchNextPage()}
							disabled={pages.isFetchingNextPage}
							loading={pages.isFetchingNextPage}
						>
							Show more
						</Button>
					) : null}
				</PageToolbar>
			</ListState>
		</ListLayout>
	);
}
