import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { defaultRunnerChecks } from "@tedix/api-contract/schemas/runner-policy";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { WorkItemListRowSchema } from "@tedix/api-contract/contracts/work-items";
import {
	WorkExecutorSchema,
	WorkItemDispositionSchema,
	type WorkExecutor,
	type WorkItem,
} from "@tedix/api-contract/schemas/work-items";
import { useEffect, useId, useMemo, useState } from "react";
import type { z } from "zod";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Input } from "@/components/kumo/input";
import { Label } from "@/components/kumo/label";
import { Link } from "@/components/kumo/link";
import { PageToolbar } from "@/components/kumo/page";
import { ListLayout } from "@/components/kumo/page-shell";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/kumo/table";
import { Text } from "@/components/kumo/text";
import {
	WORK_EXECUTOR_LABELS,
	workExecutorLabel,
} from "@/components/work-dispatch-app";
import {
	dispositionVariant,
	workOwnerName,
} from "@/components/work-factory-pages";
import {
	listRowProps,
	useListShortcuts,
} from "@/components/use-list-shortcuts";
import { useWorkPrincipalNames } from "@/components/work-operations-shared";
import {
	TruncatedWorkLink,
	WorkSectionIntro,
} from "@/components/work-surface-primitives";
import { ListEmpty, ListState } from "@/components/list-state";
import {
	projectListQueryOptions,
	workItemPagesQueryOptions,
	workTriageQueryOptions,
} from "@/lib/os-query-options";
import { formatDurationBetween } from "@/lib/time";
import { useNow } from "@/lib/use-now";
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
	| "executor"
	| "readiness"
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
			| "reviewRound"
			| "reviewerId"
			| "reviewerType"
			| "stewardId"
			| "stewardType"
			| "latestAttempt"
			| "activeAttempt"
			| "readiness"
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
	not_before: "Waiting for its start date",
	landed_verifying: "Delivered, checking",
	already_running: "Work in progress",
};
const READINESS_FILTER_LABELS = {
	ready: "Ready to start",
	not_ready: "Cannot start yet",
} as const;
const ALL = "all";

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

function Filter<T extends string>({
	label,
	value,
	options,
	onChange,
}: {
	label: string;
	value: T | undefined;
	options: Record<T, string>;
	onChange: (value: T | undefined) => void;
}) {
	const id = useId();
	const items = { [ALL]: `Any ${label.toLowerCase()}`, ...options };
	return (
		<div className="grid min-w-0 gap-1">
			<Label htmlFor={id}>{label}</Label>
			<Select
				value={value ?? ALL}
				items={items}
				onValueChange={(next) =>
					onChange(!next || next === ALL ? undefined : (next as T))
				}
			>
				<SelectTrigger id={id} className="w-full">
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
		</div>
	);
}

/** The epic is the parent Work Item; its title and date come from the loaded rows. */
function epicOf(item: WorkItemRow, items: readonly WorkItemRow[]) {
	if (!item.parentWorkItemId) return null;
	const parent = items.find((row) => row.id === item.parentWorkItemId);
	return {
		id: item.parentWorkItemId,
		title: parent?.title,
		due: parent && due(parent),
	};
}

function AllWorkTable({
	items,
	projectNames,
	principalNames,
}: {
	items: readonly WorkItemRow[];
	projectNames: ReadonlyMap<string, string>;
	principalNames?: Map<string, string>;
}) {
	const now = useNow(
		items.some((item) => item.disposition === "accepted"),
		60_000,
	);
	const { activeId, sheet } = useListShortcuts(items.map((item) => item.id));
	return (
		<>
			{sheet}
			<Table
				scrollLabel="All work"
				mobileLayout="stacked"
				className="table-fixed sm:min-w-[54rem]"
			>
				<TableHeader>
					<TableRow>
						<TableHead scope="col" sticky="left" className="w-[24%]">
							Title
						</TableHead>
						<TableHead scope="col" className="w-[12%]">
							{OS_COPY.work.status}
						</TableHead>
						<TableHead scope="col" className="w-[25%]">
							Next action
						</TableHead>
						<TableHead scope="col" className="w-[15%]">
							{OS_COPY.work.project}
						</TableHead>
						<TableHead scope="col" className="w-[14%]">
							{OS_COPY.work.owner}
						</TableHead>
						<TableHead scope="col" className="w-[10%]">
							{OS_COPY.work.due}
						</TableHead>
					</TableRow>
				</TableHeader>
				<TableBody>
					{items.map((item) => {
						const project = item.projectId
							? projectNames.get(item.projectId)
							: undefined;
						const owner = workOwnerName(
							item.accountableOwnerType,
							item.accountableOwnerId,
							principalNames,
						);
						const executor = executorLabel(item);
						const dueOn = due(item);
						const epic = epicOf(item, items);
						const next = nextWorkAction(item, owner, now, principalNames);
						const elapsed = formatDurationBetween(
							next?.since,
							new Date(now).toISOString(),
						);
						const delivery = item.latestAttempt?.delivery;
						const verification = formatDurationBetween(
							delivery?.landedAt,
							delivery?.verifiedAt,
						);
						const closeout = formatDurationBetween(
							delivery?.verifiedAt,
							item.completedAt,
						);
						return (
							<TableRow key={item.id} {...listRowProps(item.id, activeId)}>
								<TableCell sticky="left" className="py-2! whitespace-normal">
									<Link
										variant="record"
										href={`/work/items/${item.id}`}
										className="font-medium"
									>
										<span className="line-clamp-2">
											{plainWorkText(item.title)}
										</span>
									</Link>
								</TableCell>
								<TableCell
									className="py-2! whitespace-normal align-top!"
									label={OS_COPY.work.status}
								>
									<div className="grid gap-1 max-sm:justify-items-end">
										<Badge variant={dispositionVariant(item.disposition)}>
											{OS_COPY.work.dispositions[item.disposition]}
										</Badge>
										<Text as="span" role="caption" tone="secondary">
											{PRIORITY_LABELS[item.priority]}
										</Text>
									</div>
								</TableCell>
								<TableCell
									className="py-2! whitespace-normal align-top!"
									label="Next action"
								>
									{next && (
										<div className="grid gap-0.5">
											<span className="font-medium">{next.label}</span>
											<Text as="span" role="caption" tone="secondary">
												{next.who}
												{elapsed ? ` · ${elapsed}` : ""}
											</Text>
											{next.missing && (
												<Text
													as="span"
													role="caption"
													tone="secondary"
													className="line-clamp-3 break-words"
													title={plainWorkText(next.missing)}
												>
													Needs · {plainWorkText(next.missing)}
												</Text>
											)}
										</div>
									)}
									{(verification || closeout) && (
										<div className="mt-1 grid gap-0.5">
											{verification && (
												<Text as="span" role="caption" tone="secondary">
													Landed to verified · {verification}
												</Text>
											)}
											{closeout && (
												<Text as="span" role="caption" tone="secondary">
													Verified to closed · {closeout}
												</Text>
											)}
										</div>
									)}
								</TableCell>
								<TableCell
									className="py-2! whitespace-normal align-top!"
									label={OS_COPY.work.project}
								>
									<div className="grid min-w-0 gap-0.5">
										<div className="min-w-0">
											{item.projectId ? (
												<TruncatedWorkLink
													href={`/work/projects/${item.projectId}`}
													className="sm:block sm:max-w-full sm:truncate"
												>
													{project ?? "Open project"}
												</TruncatedWorkLink>
											) : (
												<Text
													as="span"
													tone="secondary"
													className="sm:block sm:truncate"
												>
													No project
												</Text>
											)}
										</div>
										<Text
											as="span"
											role="caption"
											tone="secondary"
											className="min-w-0 sm:truncate"
										>
											{epic ? (
												<>
													<TruncatedWorkLink
														href={`/work/items/${epic.id}`}
														className="sm:inline-block sm:max-w-full sm:align-bottom sm:truncate"
													>
														{epic.title
															? plainWorkText(epic.title)
															: "Open parent item"}
													</TruncatedWorkLink>
													{epic.due ? (
														<>
															{" "}
															· target{" "}
															<time dateTime={epic.due}>
																{workDate(epic.due)}
															</time>
														</>
													) : null}
												</>
											) : (
												"No parent item"
											)}
										</Text>
									</div>
								</TableCell>
								<TableCell
									className="py-2! whitespace-normal align-top!"
									label={OS_COPY.work.owner}
									title={owner}
								>
									<div className="grid min-w-0 gap-0.5">
										<span className="min-w-0 sm:truncate">{owner}</span>
										<Text
											as="span"
											role="caption"
											tone="secondary"
											className="min-w-0 sm:truncate"
										>
											{executor}
										</Text>
									</div>
								</TableCell>
								<TableCell
									className="py-2! align-top!"
									label={OS_COPY.work.due}
								>
									{dueOn ? (
										<time dateTime={dueOn}>{workDate(dueOn)}</time>
									) : (
										<Text as="span" tone="secondary">
											{OS_COPY.work.noDue}
										</Text>
									)}
								</TableCell>
							</TableRow>
						);
					})}
				</TableBody>
			</Table>
		</>
	);
}

/**
 * What the list asks the server for. Without a status filter it leaves out
 * proposed Work Items: they wait in Triage until someone accepts them.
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
		executor: filters.executor,
		...(filters.readiness ? { readiness: filters.readiness } : {}),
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
	const id = useId();
	const [text, setText] = useState(value ?? "");
	useEffect(() => setText(value ?? ""), [value]);
	useEffect(() => {
		const next = text.trim() || undefined;
		if (next === (value?.trim() || undefined)) return;
		const timer = setTimeout(() => onChange(next), 300);
		return () => clearTimeout(timer);
	}, [text, value, onChange]);
	return (
		<div className="grid min-w-0 gap-1">
			<Label htmlFor={id}>{OS_COPY.work.searchTitle}</Label>
			<Input
				id={id}
				type="search"
				value={text}
				placeholder={OS_COPY.work.searchTitlePlaceholder}
				maxLength={200}
				onChange={(event) => setText(event.target.value)}
			/>
		</div>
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
		<Text className="m-0">
			<Link href={`/work?${search}`}>
				{count} proposed {count === 1 ? "task waits" : "tasks wait"} for a
				decision
			</Link>
		</Text>
	);
}

const DONE_STATUSES = ["completed", "cancelled"] as const;

/**
 * Work → Planned → All work: accepted, completed and cancelled Work Items in
 * one list, filtered in the URL. Proposed ones wait in Needs you unless the
 * status filter asks for them. Work → Done is the same list kept to finished
 * Work Items, completed unless the filter asks for cancelled ones.
 */
export function WorkItemsView({
	filters: requested,
	onFiltersChange,
	done = false,
}: {
	filters: WorkItemsFilters;
	onFiltersChange: (filters: WorkItemsFilters) => void;
	done?: boolean;
}) {
	const filters = done
		? {
				...requested,
				group: undefined,
				status:
					requested.status === "cancelled"
						? ("cancelled" as const)
						: ("completed" as const),
			}
		: requested;
	const pages = useInfiniteQuery(
		workItemPagesQueryOptions({
			...allWorkQuery(filters),
			...(done ? {} : { includeReadiness: true }),
		}),
	);
	const readinessCounts = done
		? undefined
		: pages.data?.pages[0]?.readinessCounts;
	const showTriage = !filters.status && !filters.group && !filters.goal;
	const triage = useQuery({
		...workTriageQueryOptions(filters.project),
		enabled: showTriage,
	});
	const inTriage = showTriage ? triageCount(triage.data, filters.project) : 0;
	const projects = useQuery(projectListQueryOptions(100));
	const projectNames = useMemo(
		() =>
			new Map(
				(projects.data?.data ?? []).map((project) => [
					project.id,
					project.name,
				]),
			),
		[projects.data],
	);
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
			status: filters.status,
			project: filters.project,
			group: filters.group,
			goal: filters.goal,
			executor: filters.executor,
			readiness: filters.readiness,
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
	return (
		<>
			<WorkSectionIntro
				description={
					done
						? "Finished Work Items, newest first."
						: filters.status === "open"
							? "Open Work Items, most important first."
							: "Accepted, completed and cancelled Work Items, most important first."
				}
			/>
			<ListLayout
				toolbarProps={{
					role: "group",
					"aria-label": "Work filters",
					appearance: "bounded",
					className: done
						? "grid sm:grid-cols-3 lg:max-w-5xl lg:grid-cols-5"
						: "grid sm:grid-cols-2 lg:max-w-6xl lg:grid-cols-4 xl:grid-cols-8",
				}}
				toolbar={
					<>
						<TitleSearch value={filters.q} onChange={(q) => change({ q })} />
						<Filter<NonNullable<WorkItemsFilters["status"]>>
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
						<Filter
							label={OS_COPY.work.project}
							value={filters.project}
							options={Object.fromEntries(projectNames)}
							onChange={(project) => change({ project })}
						/>
						{!done && (
							<Filter
								label="Work group"
								value={filters.group}
								options={{ none: "No work group" }}
								onChange={(group) => change({ group })}
							/>
						)}
						<Filter
							label="Priority"
							value={filters.priority}
							options={PRIORITY_LABELS}
							onChange={(priority) => change({ priority })}
						/>
						<Filter
							label={OS_COPY.work.owner}
							value={filters.owner}
							options={owners}
							onChange={(owner) => change({ owner })}
						/>
						<Filter<WorkExecutor>
							label="Done by"
							value={filters.executor}
							options={WORK_EXECUTOR_LABELS}
							onChange={(executor) => change({ executor })}
						/>
						{done ? null : (
							<Filter
								label="Readiness"
								value={filters.readiness}
								options={READINESS_FILTER_LABELS}
								onChange={(readiness) => change({ readiness })}
							/>
						)}
					</>
				}
			>
				{done ? null : (
					<TriageLink count={inTriage} project={filters.project} />
				)}
				{filters.goal && (
					<div>
						<Button
							variant="ghost"
							size="sm"
							onClick={() => change({ goal: undefined })}
						>
							Clear goal filter
						</Button>
					</div>
				)}
				{readinessCounts ? (
					<Text className="m-0" tone="secondary" aria-live="polite">
						Accepted work: {readinessSummary(readinessCounts)}. Readiness is the
						check runners make before they start a task.
					</Text>
				) : null}
				<ListState
					query={pages}
					label="Work Items"
					rows={8}
					rowClassName="h-11"
					isEmpty={!items.length}
					empty={
						filters.status ||
						titleText(filters) ||
						filters.priority ||
						filters.owner ||
						filters.project ||
						filters.goal ||
						filters.group ||
						filters.executor ||
						filters.readiness ? (
							<ListEmpty
								title={OS_COPY.work.noMatch}
								description="Clear a filter or the title text to see more Work Items."
							/>
						) : (
							<ListEmpty
								title={
									done ? "No finished Work Items yet" : "No Work Items yet"
								}
								description={
									done
										? "Work Items appear here once they are completed or cancelled."
										: "Ask an agent in a workspace chat to plan work. Accepted Work Items appear here."
								}
							/>
						)
					}
				>
					<AllWorkTable
						items={items}
						projectNames={projectNames}
						principalNames={principalNames}
					/>
					<PageToolbar appearance="inline">
						<Text tone="secondary" aria-live="polite">
							{pages.hasNextPage
								? `Showing the ${items.length} newest of ${total}. Priority order covers what is shown.`
								: `${total} ${total === 1 ? "Work Item" : "Work Items"}`}
						</Text>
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
		</>
	);
}
