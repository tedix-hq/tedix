import { CaretRight, Play } from "@phosphor-icons/react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import type {
	OsGadgetExecution,
	OsGadgetExportDescriptor,
	OsGadgetManifest,
} from "@tedix/api-contract/schemas/os-gadgets";
import {
	useContext,
	useEffect,
	useMemo,
	useState,
	type ReactNode,
} from "react";
import { RunDetails } from "@/components/canvas-gadget-execution-details";
import {
	appChangeLabel,
	appChangeLabels,
	type AppChangeLabels,
	runStarter,
	runSummary,
	TERMINAL_EXECUTION_STATUSES,
} from "@/components/canvas-gadget-execution-result";
import { RunManuallyForm } from "@/components/canvas-gadget-run-form";
import { LoadError } from "@/components/kumo/alert";
import { Badge, type BadgeVariant } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Empty } from "@/components/kumo/empty";
import { KumoSelect } from "@/components/kumo/select";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import { WorkActorDirectoryContext } from "@/components/work-actor-avatar";
import { useOsFormattingPreferences } from "@/lib/format";
import { gadgetExecutionsQueryOptions } from "@/lib/query-options/workspace-apps";
import { absoluteTime, formatDurationBetween, relativeTime } from "@/lib/time";
import { cn } from "@/lib/utils";
import {
	useWorkspaceEventStreamOpen,
	workspacePollMs,
} from "@/lib/workspace-event-stream";
import type { ActorDirectory } from "@/lib/work-actor";

const GADGET_EXECUTION_LIMIT = 20;
// The contract accepts at most 200 receipts per request.
const GADGET_EXECUTION_MAX_LIMIT = 200;

type RunFilter =
	| "all"
	| "awaiting_approval"
	| "running"
	| "completed"
	| "failed_or_denied";

const RUN_FILTERS: { value: RunFilter; label: string }[] = [
	{ value: "all", label: "All" },
	{ value: "awaiting_approval", label: "Needs approval" },
	{ value: "running", label: "Running" },
	{ value: "completed", label: "Completed" },
	{ value: "failed_or_denied", label: "Failed or denied" },
];

// The API filters on one status. "Failed or denied" spans two, so it loads
// every status and keeps the matching rows here.
function matchesRunFilter(
	execution: OsGadgetExecution,
	filter: RunFilter,
): boolean {
	if (filter === "all") return true;
	if (filter === "failed_or_denied") {
		return execution.status === "failed" || execution.status === "denied";
	}
	return execution.status === filter;
}

function serverStatus(filter: RunFilter) {
	return filter === "all" || filter === "failed_or_denied" ? undefined : filter;
}

const EXECUTION_VARIANTS: Record<OsGadgetExecution["status"], BadgeVariant> = {
	denied: "error",
	queued: "info",
	awaiting_approval: "warning",
	running: "info",
	paused: "secondary",
	completed: "success",
	failed: "error",
	canceled: "outline",
};

/** The plain word a run shows in the list; the chip colour comes from EXECUTION_VARIANTS. */
const RUN_STATUS: Record<OsGadgetExecution["status"], { label: string }> = {
	completed: { label: "Done" },
	failed: { label: "Failed" },
	denied: { label: "Blocked" },
	running: { label: "Running" },
	queued: { label: "Starting" },
	awaiting_approval: { label: "Needs approval" },
	paused: { label: "Paused" },
	canceled: { label: "Canceled" },
};

function executionStatusVariant(
	status: OsGadgetExecution["status"],
): BadgeVariant {
	return EXECUTION_VARIANTS[status];
}

function isTrace(execution: OsGadgetExecution): boolean {
	return execution.policyDecision.reasons.includes("runtime_trace");
}

function RunRow({
	execution,
	open,
	onToggle,
	directory,
	changes,
	children,
}: {
	execution: OsGadgetExecution;
	open: boolean;
	onToggle: () => void;
	directory: ActorDirectory;
	changes: AppChangeLabels;
	children: ReactNode;
}) {
	const status = RUN_STATUS[execution.status];
	const duration = formatDurationBetween(
		execution.createdAt,
		execution.completedAt,
	);
	return (
		<li className="min-w-0">
			<Button
				type="button"
				aria-expanded={open}
				onClick={onToggle}
				variant="ghost"
				multiline
				className={cn(
					"grid w-full min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center justify-stretch gap-x-3 gap-y-0.5 rounded-none border-kumo-hairline border-b px-3 py-2 text-left shadow-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-kumo-focus",
					open && "bg-kumo-tint/40",
				)}
			>
				<span className="flex min-w-0 items-center gap-2">
					<CaretRight
						size={12}
						aria-hidden
						className={cn(
							"shrink-0 text-kumo-subtle transition-transform motion-reduce:transition-none",
							open && "rotate-90",
						)}
					/>
					<Badge
						variant={executionStatusVariant(execution.status)}
						className="shrink-0"
					>
						{status.label}
					</Badge>
					<Text as="span" role="label" className="min-w-0 truncate">
						{runStarter(execution, directory, changes)}
					</Text>
				</span>
				<Text
					as="span"
					role="caption"
					tone="secondary"
					className="text-right tabular-nums"
				>
					<time
						dateTime={execution.createdAt}
						title={absoluteTime(execution.createdAt)}
					>
						{relativeTime(execution.createdAt)}
					</time>
				</Text>
				<Text
					as="span"
					role="caption"
					tone="secondary"
					className="min-w-0 truncate pl-9"
				>
					{runSummary(execution, changes)}
				</Text>
				<Text
					as="span"
					role="caption"
					tone="secondary"
					className="text-right tabular-nums"
				>
					{duration ?? ""}
				</Text>
			</Button>
			{open && children}
		</li>
	);
}

function ShowMore({
	limit,
	loading,
	onLimit,
}: {
	limit: number;
	loading: boolean;
	onLimit: (limit: number) => void;
}) {
	return limit < GADGET_EXECUTION_MAX_LIMIT ? (
		<div className="p-3">
			<Button
				size="xs"
				variant="outline"
				loading={loading}
				onClick={() => onLimit(Math.min(limit * 2, GADGET_EXECUTION_MAX_LIMIT))}
			>
				Show more
			</Button>
		</div>
	) : (
		<Text as="p" tone="secondary" className="m-0 p-3">
			Showing the latest {GADGET_EXECUTION_MAX_LIMIT} receipts; older runs are
			not listed here.
		</Text>
	);
}

function RunsHeading({ children }: { children: string }) {
	return (
		<Text
			as="h3"
			role="label"
			weight="medium"
			className="m-0 border-kumo-hairline border-b px-3 pt-4 pb-2"
		>
			{children}
		</Text>
	);
}

/** Keeps a list current while one of its runs has not finished. */
function pollWhileRunning(
	items: OsGadgetExecution[] | undefined,
	streamOpen: boolean,
) {
	return items?.some(
		(execution) =>
			!isTrace(execution) && !TERMINAL_EXECUTION_STATUSES.has(execution.status),
	)
		? workspacePollMs(streamOpen, 2_500)
		: false;
}

/**
 * An app's runs. When the app declares what people can save, change or delete,
 * those come first in their own list, and page loads and the rest follow.
 */
export function CanvasGadgetExecutions({
	workspaceId,
	gadgetId,
	exportDescriptors = [],
	exportRevision,
	operations,
	onSelectedExecutionChange,
}: {
	workspaceId: string;
	gadgetId: string;
	exportDescriptors?: OsGadgetExportDescriptor[];
	exportRevision?: number;
	/** The steps the app declares; its changes are listed first. */
	operations?: OsGadgetManifest["operations"];
	onSelectedExecutionChange?: (execution: OsGadgetExecution | null) => void;
}) {
	useOsFormattingPreferences();
	const directory = useContext(WorkActorDirectoryContext);
	const [openId, setOpenId] = useState<string | null>(null);
	const [started, setStarted] = useState<OsGadgetExecution | null>(null);
	const [formOpen, setFormOpen] = useState(false);
	const [filter, setFilter] = useState<RunFilter>("all");
	const [limit, setLimit] = useState(GADGET_EXECUTION_LIMIT);
	const [changesLimit, setChangesLimit] = useState(GADGET_EXECUTION_LIMIT);
	const changes = useMemo(() => appChangeLabels(operations), [operations]);
	const listsChanges = changes.size > 0;
	const status = serverStatus(filter);

	const streamOpen = useWorkspaceEventStreamOpen();
	const executions = useQuery({
		...gadgetExecutionsQueryOptions(workspaceId, gadgetId, limit, {
			includeTraces: false,
			...(status ? { status } : {}),
		}),
		// Keep the rows on screen while a bigger page or another filter loads.
		placeholderData: keepPreviousData,
		refetchInterval: (query) =>
			pollWhileRunning(query.state.data?.items, streamOpen),
	});
	// Asked for on their own: open screens load the page again after every
	// change, so the newest runs alone can hold no change at all.
	const changeRuns = useQuery({
		...gadgetExecutionsQueryOptions(workspaceId, gadgetId, changesLimit, {
			includeTraces: false,
			methods: [...changes.keys()],
			...(status ? { status } : {}),
		}),
		enabled: listsChanges,
		placeholderData: keepPreviousData,
		refetchInterval: (query) =>
			pollWhileRunning(query.state.data?.items, streamOpen),
	});
	const changed = (changeRuns.data?.items ?? []).filter((execution) =>
		matchesRunFilter(execution, filter),
	);
	const runs = useMemo(() => {
		const listed = (executions.data?.items ?? []).filter(
			(execution) => !isTrace(execution) && matchesRunFilter(execution, filter),
		);
		// A manual run shows at once, before the list catches up with it.
		return started &&
			matchesRunFilter(started, filter) &&
			!listed.some((execution) => execution.id === started.id)
			? [started, ...listed]
			: listed;
	}, [executions.data, started, filter]);

	const otherRuns = listsChanges
		? runs.filter((execution) => !appChangeLabel(execution, changes))
		: runs;

	// The app preview follows the open run, else the newest one.
	const selectedExecution =
		[...runs, ...changed].find((execution) => execution.id === openId) ??
		runs[0] ??
		null;
	useEffect(() => {
		onSelectedExecutionChange?.(selectedExecution);
	}, [onSelectedExecutionChange, selectedExecution]);

	const rows = (label: string, items: OsGadgetExecution[]) => (
		<ul aria-label={label} className="m-0 min-w-0 list-none p-0">
			{items.map((execution) => (
				<RunRow
					key={execution.id}
					execution={execution}
					directory={directory}
					changes={changes}
					open={openId === execution.id}
					onToggle={() =>
						setOpenId(openId === execution.id ? null : execution.id)
					}
				>
					<RunDetails
						execution={execution}
						directory={directory}
						changes={changes}
						exportDescriptors={
							exportRevision === undefined ||
							execution.revision === exportRevision
								? exportDescriptors
								: []
						}
					/>
				</RunRow>
			))}
		</ul>
	);

	return (
		<section className="canvas-history" data-gadget-executions>
			<div className="canvas-history-header">
				<Text as="h2" role="label" tone="secondary" className="m-0">
					{runs.length > 0 && !listsChanges
						? `${runs.length} ${filter === "all" ? "recent " : ""}${runs.length === 1 ? "run" : "runs"}`
						: "Runs"}
				</Text>
				<KumoSelect
					aria-label="Filter runs by status"
					className="ml-auto w-auto"
					size="sm"
					value={filter}
					items={RUN_FILTERS}
					onValueChange={(value) => {
						if (!value) return;
						setFilter(value);
						setLimit(GADGET_EXECUTION_LIMIT);
						setChangesLimit(GADGET_EXECUTION_LIMIT);
					}}
				/>
				{!formOpen && (
					<Button size="xs" variant="outline" onClick={() => setFormOpen(true)}>
						<Play size={12} /> Run manually
					</Button>
				)}
			</div>
			<div className="canvas-history-body">
				{formOpen && (
					<RunManuallyForm
						workspaceId={workspaceId}
						gadgetId={gadgetId}
						onClose={() => setFormOpen(false)}
						onStarted={(execution) => {
							setStarted(execution);
							setOpenId(execution.id);
							setFormOpen(false);
						}}
					/>
				)}
				{listsChanges && (
					<>
						<RunsHeading>Changes</RunsHeading>
						{changeRuns.isPending && (
							<div className="p-4">
								<ListSkeleton rows={2} />
							</div>
						)}
						{changeRuns.isError && (
							<div className="p-4">
								<LoadError
									title="Changes are unavailable"
									error={changeRuns.error}
									onRetry={() => {
										void changeRuns.refetch();
									}}
									retrying={changeRuns.isFetching}
								/>
							</div>
						)}
						{changeRuns.data && changed.length === 0 && (
							<Text as="p" tone="secondary" className="m-0 p-3">
								{changeRuns.data.truncated
									? "None of the latest runs changed anything. Show more to look further back."
									: filter === "all"
										? "Nothing has been changed in this app yet."
										: "No changes have this status."}
							</Text>
						)}
						{changed.length > 0 && rows("Changes", changed)}
						{changeRuns.data?.truncated && (
							<ShowMore
								limit={changesLimit}
								loading={changeRuns.isFetching}
								onLimit={setChangesLimit}
							/>
						)}
						{otherRuns.length > 0 && (
							<RunsHeading>Page loads and other runs</RunsHeading>
						)}
					</>
				)}
				{executions.isPending && (
					<div className="p-4">
						<ListSkeleton rows={3} />
					</div>
				)}
				{executions.isError && (
					<div className="p-4">
						<LoadError
							title="History is unavailable"
							error={executions.error}
							onRetry={() => {
								void executions.refetch();
							}}
							retrying={executions.isFetching}
						/>
					</div>
				)}
				{executions.data && runs.length === 0 && !listsChanges && (
					<div className="p-4">
						{filter === "all" ? (
							<Empty
								appearance="quiet"
								title="No runs yet"
								description="Runs appear here when someone uses the app, a schedule runs, or you run it manually."
							/>
						) : (
							<Empty
								appearance="quiet"
								title="No matching runs"
								description={
									executions.data.truncated
										? "None of the latest runs match this status. Show more to look further back."
										: "No runs have this status."
								}
							/>
						)}
					</div>
				)}
				{otherRuns.length > 0 && rows("Runs", otherRuns)}
				{executions.data?.truncated && (
					<ShowMore
						limit={limit}
						loading={executions.isFetching}
						onLimit={setLimit}
					/>
				)}
			</div>
		</section>
	);
}
