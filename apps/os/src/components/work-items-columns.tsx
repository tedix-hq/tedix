import { defaultRunnerChecks } from "@tedix/api-contract/schemas/runner-policy";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { WorkItemListRowSchema } from "@tedix/api-contract/schemas/work-item-list-result";
import { WorkExecutorSchema } from "@tedix/api-contract/schemas/work-execution";
import { type WorkItem } from "@tedix/api-contract/schemas/work-item-record";
import type { ReactNode } from "react";
import type { z } from "zod";
import { Badge } from "@/components/kumo/badge";
import { type TableColumn } from "@/components/kumo/data-table";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";
import { workExecutorLabel } from "@/components/work-executor-labels";
import {
	dispositionVariant,
	workOwnerName,
} from "@/components/work-item-status";
import { absoluteTime, relativeTime } from "@/lib/time";
import { formatAttemptCostUsd } from "@/lib/work-attempt-telemetry";
import { plainWorkText, workDate } from "@/lib/work-detail";
import { workStatusDetail } from "@/lib/work-display";
import { type WorkHomeSearch } from "@/lib/work-home-search";
import { OS_COPY } from "@/shared/os-copy";

export type WorkItemsFilters = Pick<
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
export type WorkItemRow = Pick<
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

export const PRIORITY_LABELS: Record<WorkItem["priority"], string> = {
	urgent: "Urgent",
	high: "High",
	normal: "Normal",
	low: "Low",
};
export const PRIORITY_ORDER = Object.keys(PRIORITY_LABELS);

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

export const WAIT_LABELS = {
	capability: "Capability",
	person: "A person’s answer",
	start_date: "Start date",
	check: "Independent check",
	failure_limit: "Failure limit",
	other: "Other reason",
} satisfies Record<NonNullable<WorkItemsFilters["waitingFor"]>, string>;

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
	executor: string,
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
			: executor;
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
				(reason ? workStatusDetail(reason) : "Check the hold on the Work Item"),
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
		return { text: "Not recorded", title: `${runs}; none reported a cost` };
	return cost.unreported > 0
		? {
				text: `≥ ${amount}`,
				title: `${runs}; ${cost.unreported} reported no cost`,
			}
		: { text: amount, title: runs };
}

const updatedAt = (item: WorkItemRow) => item.updatedAt ?? item.createdAt;
export const workItemHref = (id: string) => `/work/items/${id}`;
export const isOpen = (item: WorkItemRow) =>
	item.disposition === "proposed" || item.disposition === "accepted";

export type RowContext = {
	items: readonly WorkItemRow[];
	factsByItem: WeakMap<WorkItemRow, ReturnType<typeof computeRowFacts>>;
	principalNames?: Map<string, string>;
	now: number;
	planned: boolean;
	requests: Map<string, string>;
	capabilityLinks?: Record<string, string>;
};

export function WaitingFor({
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

function computeRowFacts(item: WorkItemRow, context: RowContext) {
	const owner = workOwnerName(
		item.accountableOwnerType,
		item.accountableOwnerId,
		context.principalNames,
	);
	const executor = executorLabel(item);
	return {
		owner,
		executor,
		next: nextWorkAction(
			item,
			owner,
			executor,
			context.now,
			context.principalNames,
		),
		project: item.projectId ? (item.projectName ?? "Open project") : null,
		parent: parentOf(item, context.items),
		cost: runCostLabel(item.runCost),
	};
}

export function rowFacts(item: WorkItemRow, context: RowContext) {
	const cached = context.factsByItem.get(item);
	if (cached) return cached;
	const facts = computeRowFacts(item, context);
	context.factsByItem.set(item, facts);
	return facts;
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

export function UpdatedTime({ item }: { item: WorkItemRow }) {
	const at = updatedAt(item);
	return (
		<time dateTime={at} title={absoluteTime(at)}>
			{relativeTime(at)}
		</time>
	);
}

export function WorkDeliveryEvidence({ item }: { item: WorkItemRow }) {
	const delivery = item.latestAttempt?.delivery;
	return (
		<span className="grid gap-0.5">
			<Link href={`${workItemHref(item.id)}?tab=evidence`}>View evidence</Link>
			{delivery?.verifiedAt || delivery?.landedAt ? (
				<Text as="span" role="caption" tone="secondary">
					{delivery.verifiedAt
						? `Verified ${workDate(delivery.verifiedAt)}`
						: "Landed · Verification pending"}
				</Text>
			) : null}
		</span>
	);
}

export function workColumns(context: RowContext): TableColumn<WorkItemRow>[] {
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
		...(!context.planned
			? [
					{
						header: "Delivery evidence",
						width: "10rem",
						cellClassName: "whitespace-normal",
						accessor: (item: WorkItemRow) => (
							<WorkDeliveryEvidence item={item} />
						),
					},
				]
			: []),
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
