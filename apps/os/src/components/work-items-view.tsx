import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { defaultRunnerChecks } from "@tedix/api-contract/schemas/runner-policy";
import type { WorkItemListRowSchema } from "@tedix/api-contract/contracts/work-items";
import {
	FAILED_LIVE_VERIFICATION_REASON,
	LANDED_VERIFICATION_REASON,
	WorkExecutorSchema,
	WorkItemDispositionSchema,
	type WorkExecutor,
	type WorkItem,
} from "@tedix/api-contract/schemas/work-items";
import { useId, useMemo } from "react";
import type { z } from "zod";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Empty } from "@/components/kumo/empty";
import { Label } from "@/components/kumo/label";
import { Link } from "@/components/kumo/link";
import { Page } from "@/components/kumo/page";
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
import { useWorkPrincipalNames } from "@/components/work-operations-shared";
import {
	TruncatedWorkLink,
	WorkListSkeleton,
	WorkPageHeader,
	WorkReadFailure,
} from "@/components/work-surface-primitives";
import {
	projectListQueryOptions,
	workItemPagesQueryOptions,
	workTriageQueryOptions,
} from "@/lib/os-query-options";
import { formatDurationBetween } from "@/lib/time";
import { useNow } from "@/lib/use-now";
import { plainWorkText, workDate } from "@/lib/work-detail";
import type { WorkHomeSearch } from "@/lib/work-home-search";
import { OS_COPY } from "@/shared/os-copy";

type WorkItemsFilters = Pick<WorkHomeSearch, "status" | "project" | "executor">;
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
		>
	>;

const PRIORITY_LABELS: Record<WorkItem["priority"], string> = {
	urgent: "Urgent",
	high: "High",
	normal: "Normal",
	low: "Low",
};
const PRIORITY_ORDER = Object.keys(PRIORITY_LABELS);
const ALL = "all";

const due = (item: WorkItemRow) => item.deadline || item.dueDate;

/** Urgent first; within one priority the nearest due date, undated last. */
export function sortWorkItems<T extends WorkItemRow>(items: readonly T[]): T[] {
	return [...items].sort(
		(a, b) =>
			PRIORITY_ORDER.indexOf(a.priority) - PRIORITY_ORDER.indexOf(b.priority) ||
			Number(!due(a)) - Number(!due(b)) ||
			(due(a) ?? "").localeCompare(due(b) ?? "") ||
			b.createdAt.localeCompare(a.createdAt),
	);
}

function executorLabel(item: WorkItemRow): string {
	if (item.executorType === "human") return "Human";
	if (item.executorType === "tedi") return "Tedi";
	if (item.executorType === "team") return `Team · ${item.executorId}`;
	if (item.executorType === "organization")
		return `Organization · ${item.executorId}`;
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
	const verifying = reason === LANDED_VERIFICATION_REASON;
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
							? (names?.get(item.reviewExecutorId) ?? item.reviewExecutorId)
							: "Independent executor"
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
			label: verifying ? "Landed, verifying" : "Work in progress",
			who: harness.success
				? workExecutorLabel(harness.data)
				: holder.executorType === "tedi"
					? workOwnerName("tedi", holder.executorId, names)
					: runner,
			since: holder.startedAt,
			missing: verifying ? "Verification report" : null,
		};
	}
	if (item.dispatchState === "held")
		return {
			label:
				reason === FAILED_LIVE_VERIFICATION_REASON
					? FAILED_LIVE_VERIFICATION_REASON
					: last?.outcome === "landed_unverified"
						? "Unblock verification"
						: "Review the hold",
			who: reviewer,
			since,
			missing: note ?? missing ?? reason ?? "Check the hold on the Work item",
		};
	if (last?.outcome === "landed_unverified" || verifying)
		return {
			label: "Landed, verifying",
			who: "Dispatcher",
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
			label: "Review the last Attempt",
			who: item.executorId ? runner : owner,
			since,
			missing: missing ?? "A result that meets the acceptance criteria",
		};
	return {
		label: item.executorId ? "Pick up work" : "Assign an executor",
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

export function AllWorkTable({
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
	return (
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
						<TableRow key={item.id}>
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
													{epic.title ? plainWorkText(epic.title) : "Open epic"}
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
											"No epic"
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
							<TableCell className="py-2! align-top!" label={OS_COPY.work.due}>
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
	);
}

/**
 * What the list asks the server for. Without a status filter it leaves out
 * proposed Work Items: they wait in Triage until someone accepts them.
 */
export function allWorkQuery(filters: WorkItemsFilters) {
	return {
		...(filters.status
			? { disposition: filters.status }
			: { excludeDisposition: "proposed" as const }),
		projectId: filters.project,
		executor: filters.executor,
	};
}

/** Proposals waiting in triage: in one project's queue, or in every queue. */
export function triageCount(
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
export function TriageLink({
	count,
	project,
}: {
	count: number;
	project?: string;
}) {
	if (!count) return null;
	const search = new URLSearchParams({ view: "triage" });
	if (project) search.set("project", project);
	return (
		<Text className="m-0">
			<Link href={`/work?${search}`}>{count} in triage</Link>
		</Text>
	);
}

/**
 * Work → All work: accepted, completed and cancelled Work Items in one list,
 * filtered in the URL. Proposed ones wait in Triage unless the status filter
 * asks for them.
 */
export function WorkItemsView({
	filters,
	onFiltersChange,
}: {
	filters: WorkItemsFilters;
	onFiltersChange: (filters: WorkItemsFilters) => void;
}) {
	const pages = useInfiniteQuery(
		workItemPagesQueryOptions(allWorkQuery(filters)),
	);
	const triage = useQuery({
		...workTriageQueryOptions(filters.project),
		enabled: !filters.status,
	});
	const inTriage = filters.status
		? 0
		: triageCount(triage.data, filters.project);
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
	const items = useMemo(() => sortWorkItems(loaded), [loaded]);
	const principalNames = useWorkPrincipalNames(loaded[0]?.orgId);
	const total = pages.data?.pages[0]?.pagination.total ?? 0;
	const change = (next: Partial<WorkItemsFilters>) =>
		onFiltersChange({
			status: filters.status,
			project: filters.project,
			executor: filters.executor,
			...next,
		});
	return (
		<Page width="full">
			<WorkPageHeader
				title="All work"
				description="Accepted, completed and cancelled Work Items, most important first. Proposed ones wait in Triage."
			/>
			<div className="grid gap-3 sm:grid-cols-3 lg:max-w-3xl">
				<Filter
					label={OS_COPY.work.status}
					value={filters.status}
					options={
						Object.fromEntries(
							WorkItemDispositionSchema.options.map((status) => [
								status,
								OS_COPY.work.dispositions[status],
							]),
						) as Record<WorkItem["disposition"], string>
					}
					onChange={(status) => change({ status })}
				/>
				<Filter
					label={OS_COPY.work.project}
					value={filters.project}
					options={Object.fromEntries(projectNames)}
					onChange={(project) => change({ project })}
				/>
				<Filter<WorkExecutor>
					label="Executor"
					value={filters.executor}
					options={WORK_EXECUTOR_LABELS}
					onChange={(executor) => change({ executor })}
				/>
			</div>
			<TriageLink count={inTriage} project={filters.project} />
			{pages.isPending ? (
				<WorkListSkeleton rows={8} label="Loading Work Items" />
			) : pages.isError && !items.length ? (
				<WorkReadFailure
					title="Work Items unavailable"
					error={pages.error}
					onRetry={() => pages.refetch()}
					retrying={pages.isRefetching}
				/>
			) : items.length ? (
				<>
					<AllWorkTable
						items={items}
						projectNames={projectNames}
						principalNames={principalNames}
					/>
					<div className="flex flex-wrap items-center gap-3">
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
					</div>
				</>
			) : (
				<Empty
					title={
						filters.status || filters.project || filters.executor
							? "No Work Items match these filters"
							: "No Work Items yet"
					}
				/>
			)}
		</Page>
	);
}
