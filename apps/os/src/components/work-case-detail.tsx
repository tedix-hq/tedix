import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { ConfirmDialog } from "@/components/confirm-dialog";
import {
	DataTable,
	RowActionsMenu,
	type TableColumn,
} from "@/components/kumo/data-table";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import {
	DropdownMenuItem,
	DropdownMenuLinkItem,
} from "@/components/kumo/dropdown-menu";
import { Input } from "@/components/kumo/input";
import { Link } from "@/components/kumo/link";
import {
	Collection,
	PageBack,
	PageSection,
	SectionActions,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import {
	CopyableId,
	DetailFact,
	DetailFacts,
	DetailLayout,
} from "@/components/kumo/page-shell";
import { Skeleton } from "@/components/kumo/skeleton";
import { KumoTabs } from "@/components/kumo/tabs";
import { Text } from "@/components/kumo/text";
import { Textarea } from "@/components/kumo/textarea";
import {
	DueDate,
	EpicDelivery,
	StageBadge,
} from "@/components/work-case-badges";
import {
	MoveEpicToProject,
	useProjectNames,
} from "@/components/work-case-forms";
import {
	EpicProgress,
	EpicTimeline,
	useTaskOptions,
	useTaskStates,
	useTaskTitles,
} from "@/components/work-case-progress";
import {
	CASE_STAGES,
	WORK_EPIC_KIND_LABELS,
	WORK_STREAM_STAGE_LABELS,
	copyLink,
} from "@/components/work-cases-pages";
import {
	WORK_ITEM_STATE_LABELS,
	WORK_ITEM_STATE_VARIANTS,
	type WorkItemState,
} from "@/components/work-item-state";
import {
	WorkListSkeleton,
	WorkReadFailure,
} from "@/components/work-surface-primitives";
import { osApi } from "@/lib/api";
import { formatCount, useOsFormattingPreferences } from "@/lib/format";
import { orpcErrorCode } from "@/lib/orpc-error";
import { osQueryKeys } from "@/lib/os-query-options";
import { projectPortfolioQueryOptions } from "@/lib/query-options/projects";
import { workCaseDetailQueryOptions } from "@/lib/query-options/work";
import { absoluteDate, absoluteTime } from "@/lib/time";
import { useDocumentTitle } from "@/lib/use-document-title";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { formatAttemptCostUsd } from "@/lib/work-attempt-telemetry";
import { WORK_CASE_TABS, type WorkCaseTab } from "@/lib/work-route-search";
import {
	MutationError,
	OperationActor,
	OperationPicker,
	PageControls,
	useCursorPaging,
} from "./work-operations-shared";

function CaseBack() {
	return (
		<PageBack render={<Link href="/work?tab=planned&plan=groups" />}>
			All work groups
		</PageBack>
	);
}

export function WorkCasePending() {
	return (
		<DetailLayout
			back={<CaseBack />}
			isPending
			summary={<Skeleton className="h-40 w-full rounded-lg" />}
		>
			<WorkListSkeleton label="Loading work group" />
		</DetailLayout>
	);
}

const WORK_CASE_TAB_LABELS = {
	overview: "Overview",
	items: "Work Items",
	comments: "Comments",
} as const satisfies Record<WorkCaseTab, string>;

type CaseItemRow = {
	id: string;
	workItemId: string;
	title: string;
	state: WorkItemState | null;
	rationale: string | null;
};

export function WorkCasePage({
	caseId,
	tab = "overview",
	onTabChange,
}: {
	caseId: string;
	tab?: WorkCaseTab;
	onTabChange?: (tab: WorkCaseTab) => void;
}) {
	useOsFormattingPreferences();
	const client = useQueryClient();
	const itemPaging = useCursorPaging<string>();
	const detailOptions = workCaseDetailQueryOptions(caseId, itemPaging.cursor);
	const query = useQuery({
		...detailOptions,
		refetchInterval: 60_000,
	});
	const projects = useProjectNames();

	const attachedIds = (query.data?.items.data ?? []).map(
		(item) => item.workItemId,
	);
	const taskDetails = useTaskTitles(attachedIds);
	const taskStates = useTaskStates(taskDetails);
	const [attachOpen, setAttachOpen] = useState(false);
	const attachTrigger = useRef<HTMLButtonElement>(null);
	const [taskSearch, setTaskSearch] = useState("");
	const [taskId, setTaskId] = useState("");
	const [taskLabel, setTaskLabel] = useState("");
	const [rationale, setRationale] = useState("");
	const {
		options: taskOptions,
		isPending: tasksPending,
		isError: tasksFailed,
		refetch: refetchTasks,
	} = useTaskOptions(
		query.data?.workCase.projectId ?? null,
		taskSearch,
		new Set(attachedIds),
	);
	const refresh = () =>
		Promise.all([
			client.invalidateQueries({
				queryKey: detailOptions.queryKey,
			}),
			client.invalidateQueries({
				queryKey: workCaseDetailQueryOptions(caseId).queryKey,
			}),
			client.invalidateQueries({ queryKey: osQueryKeys.workCases() }),
		]);
	const update = useMutation({
		mutationFn: (stage: (typeof CASE_STAGES)[number]) => {
			if (!query.data) throw new Error("Work group is not loaded");
			return osApi.workItems.updateCase({
				caseId,
				expectedVersion: query.data.workCase.version,
				stage,
			});
		},
		onSuccess: refresh,
	});
	const delivery = useMutation({
		mutationFn: (value: {
			targetResolutionAt: string | null;
			proofRef: string | null;
		}) => {
			if (!query.data) throw new Error("Work group is not loaded");
			return osApi.workItems.updateCase({
				caseId,
				expectedVersion: query.data.workCase.version,
				...value,
			});
		},
		onSuccess: refresh,
	});
	const attach = useMutation({
		mutationFn: () =>
			osApi.workItems.attachCaseWorkItem({
				caseId,
				workItemId: taskId,
				...(rationale.trim() ? { rationale: rationale.trim() } : {}),
			}),
		onSuccess: async () => {
			itemPaging.reset();
			await refresh();
			setAttachOpen(false);
		},
	});
	const authority = useOsOperationalContext().data?.authority;
	const canMove = authority?.role === "owner" || authority?.role === "admin";
	const detach = useMutation({
		mutationFn: (workItemId: string) =>
			osApi.workItems.detachCaseWorkItem({ caseId, workItemId }),
		onSuccess: async () => {
			itemPaging.reset();
			await refresh();
		},
	});
	const portfolio = useQuery(projectPortfolioQueryOptions());
	const projectOptions = (portfolio.data?.data ?? [])
		.filter((row) => !row.project.archivedAt)
		.map((row) => ({ value: row.project.id, label: row.project.name }));
	const move = useMutation({
		mutationFn: (projectId: string) => {
			if (!query.data) throw new Error("Work group is not loaded");
			return osApi.workItems.moveCase({
				caseId,
				projectId,
				expectedVersion: query.data.workCase.version,
			});
		},
		onSuccess: refresh,
		// A stale version means someone else changed the epic: show the latest.
		onError: (error) => {
			if (orpcErrorCode(error) === "CONFLICT") void refresh();
		},
	});
	const reopen = useMutation({
		mutationFn: () => {
			if (!query.data) throw new Error("Work group is not loaded");
			return osApi.workItems.reopenCase({
				caseId,
				expectedVersion: query.data.workCase.version,
				stage: "investigating",
			});
		},
		onSuccess: refresh,
		onError: (error) => {
			if (orpcErrorCode(error) === "CONFLICT") void refresh();
		},
	});
	const [comment, setComment] = useState("");
	const addComment = useMutation({
		mutationFn: (body: string) =>
			osApi.workItems.addCaseComment({ caseId, body }),
		onSuccess: async () => {
			setComment("");
			await refresh();
		},
	});
	const [moveOpen, setMoveOpen] = useState(false);
	const [removeOpen, setRemoveOpen] = useState(false);
	const [removeTarget, setRemoveTarget] = useState<CaseItemRow | null>(null);
	useDocumentTitle(
		query.data ? `${query.data.workCase.title} · Work` : "Work group",
	);
	if (query.isPending) return <WorkCasePending />;
	if (query.isError || !query.data)
		return (
			<DetailLayout
				back={<CaseBack />}
				error={
					<WorkReadFailure
						title="Work group unavailable"
						error={query.error}
						onRetry={() => query.refetch({ cancelRefetch: false })}
						retrying={query.isFetching}
					/>
				}
			/>
		);
	const { workCase: record, runCost } = query.data;
	const costLabel = formatAttemptCostUsd(runCost?.totalUsd);
	const itemRows: CaseItemRow[] = query.data.items.data.map((item) => ({
		id: item.id,
		workItemId: item.workItemId,
		title: taskDetails.get(item.workItemId)?.title ?? "Work Item",
		state: taskStates.get(item.workItemId) ?? null,
		rationale: item.rationale,
	}));
	const counts: Partial<Record<WorkCaseTab, number>> = {
		items: itemRows.length,
		comments: query.data.notes.length,
	};
	const tabLabel = (value: WorkCaseTab) => {
		const count = counts[value];
		const more = value === "items" && query.data.items.nextCursor;
		return count
			? `${WORK_CASE_TAB_LABELS[value]} ${count}${more ? "+" : ""}`
			: WORK_CASE_TAB_LABELS[value];
	};
	const projectName = record.projectId ? projects.get(record.projectId) : null;
	const caseLink = `/work/cases/${record.id}`;
	const itemColumns: TableColumn<CaseItemRow>[] = [
		{
			header: "Work Item",
			accessor: (row) => (
				<Link
					variant="record"
					href={`/work/items/${row.workItemId}`}
					className="font-medium wrap-anywhere"
					data-case-task
				>
					{row.title}
				</Link>
			),
			width: "40%",
			cellClassName: "whitespace-normal",
		},
		{
			header: "Status",
			accessor: (row) =>
				row.state ? (
					<Badge
						variant={WORK_ITEM_STATE_VARIANTS[row.state]}
						data-work-item-state={row.state}
					>
						{WORK_ITEM_STATE_LABELS[row.state]}
					</Badge>
				) : null,
		},
		{
			header: "Why it belongs here",
			accessor: (row) => row.rationale ?? "",
			cellClassName: "whitespace-normal wrap-anywhere",
		},
	];
	const itemActions = (row: CaseItemRow) => (
		<>
			<DropdownMenuLinkItem
				render={<Link href={`/work/items/${row.workItemId}`} />}
			>
				Open
			</DropdownMenuLinkItem>
			{canMove ? (
				<DropdownMenuItem
					variant="destructive"
					data-remove-case-task
					onClick={() => {
						setRemoveTarget(row);
						setRemoveOpen(true);
					}}
				>
					Remove from work group
				</DropdownMenuItem>
			) : null}
		</>
	);

	return (
		<DetailLayout
			back={<CaseBack />}
			title={record.title}
			description={
				[
					projectName,
					record.kind === "other" ? null : WORK_EPIC_KIND_LABELS[record.kind],
				]
					.filter(Boolean)
					.join(" · ") || undefined
			}
			status={<StageBadge stage={record.stage} />}
			meta={
				record.targetResolutionAt ? (
					<li>
						<DueDate at={record.targetResolutionAt} />
					</li>
				) : null
			}
			menuLabel="More work group actions"
			menu={
				<>
					{canMove ? (
						<DropdownMenuItem onClick={() => setMoveOpen(true)}>
							Move to project
						</DropdownMenuItem>
					) : null}
					<DropdownMenuItem
						onClick={() =>
							void copyLink(`${window.location.origin}${caseLink}`)
						}
					>
						Copy link
					</DropdownMenuItem>
					<DropdownMenuItem
						onClick={() => void copyLink(record.id, "Work group ID copied")}
					>
						Copy work group ID
					</DropdownMenuItem>
				</>
			}
			tabs={
				<KumoTabs
					aria-label="Work group sections"
					variant="underline"
					value={tab}
					onValueChange={(value) => onTabChange?.(value as WorkCaseTab)}
					tabs={WORK_CASE_TABS.map((value) => ({
						value,
						label: tabLabel(value),
					}))}
				/>
			}
			summaryLabel="Work group summary"
			summary={
				<DetailFacts>
					<DetailFact label="Owner">
						<OperationActor
							type={record.accountableOwnerType}
							id={record.accountableOwnerId}
						/>
					</DetailFact>
					<DetailFact label="Target date">
						{record.targetResolutionAt ? (
							<time
								dateTime={record.targetResolutionAt}
								title={absoluteTime(record.targetResolutionAt)}
							>
								{absoluteDate(record.targetResolutionAt)}
							</time>
						) : (
							"No target date yet"
						)}
					</DetailFact>
					<DetailFact label="Delivery evidence">
						{!record.proofRef ? (
							"No evidence yet"
						) : /^https?:\/\//i.test(record.proofRef) ? (
							<Link href={record.proofRef}>{record.proofRef}</Link>
						) : (
							record.proofRef
						)}
					</DetailFact>
					{runCost && (
						<DetailFact label="Run cost">
							{costLabel
								? `Estimated cost ${costLabel} across ${formatCount(runCost.runs)} ${runCost.runs === 1 ? "run" : "runs"}`
								: runCost.runs > 0
									? "Estimated cost unavailable"
									: "No runs yet"}
							{runCost.runs > 0 &&
								` · ${formatCount(runCost.unreported)} ${runCost.unreported === 1 ? "run" : "runs"} reported no cost`}
						</DetailFact>
					)}
					<DetailFact label="Project">{projectName ?? "No project"}</DetailFact>
					<DetailFact label="Opened">
						<time
							dateTime={record.openedAt}
							title={absoluteTime(record.openedAt)}
						>
							{absoluteDate(record.openedAt)}
						</time>
					</DetailFact>
					<DetailFact label="ID">
						<CopyableId value={record.id} label="work group ID" />
					</DetailFact>
				</DetailFacts>
			}
		>
			{tab === "overview" ? (
				<>
					{query.data.timeline && (
						<>
							<EpicProgress
								waves={query.data.timeline}
								openedAt={record.openedAt}
								target={record.targetResolutionAt}
							/>
							<EpicTimeline waves={query.data.timeline} />
						</>
					)}
					<EpicDelivery
						key={`${record.targetResolutionAt}|${record.proofRef}`}
						record={record}
						isPending={delivery.isPending}
						onSave={(value) => delivery.mutate(value)}
					/>
					<MutationError error={delivery.error} />
					<PageSection>
						<SectionHeader>
							<SectionHeading>
								<SectionTitle>Stage</SectionTitle>
								<SectionDescription>
									Work Items keep their own status when a work group closes.
								</SectionDescription>
							</SectionHeading>
						</SectionHeader>
						{record.stage === "closed" ? (
							<div className="flex flex-wrap items-center gap-3">
								<Text tone="secondary">
									{canMove
										? "This work group is closed."
										: "This work group is closed. Only an owner or admin can reopen it."}
								</Text>
								{canMove ? (
									<Button
										size="sm"
										variant="outline"
										disabled={reopen.isPending}
										onClick={() => reopen.mutate()}
									>
										{reopen.isPending ? "Reopening…" : "Reopen"}
									</Button>
								) : null}
							</div>
						) : (
							<div className="flex flex-wrap gap-2">
								{CASE_STAGES.map((stage) => (
									<Button
										key={stage}
										size="sm"
										variant={
											stage === record.stage
												? "secondary"
												: stage === "closed"
													? "destructive"
													: "outline"
										}
										disabled={update.isPending || stage === record.stage}
										onClick={() => update.mutate(stage)}
									>
										{update.isPending && update.variables === stage
											? `Moving to ${WORK_STREAM_STAGE_LABELS[stage]}…`
											: WORK_STREAM_STAGE_LABELS[stage]}
									</Button>
								))}
							</div>
						)}
					</PageSection>
					<MutationError error={update.error} />
					<MutationError error={reopen.error} />
				</>
			) : tab === "items" ? (
				<PageSection aria-label="Work Items in this work group">
					<SectionHeader>
						<SectionHeading>
							<SectionTitle>Work Items ({itemRows.length})</SectionTitle>
						</SectionHeading>
						<SectionActions>
							<Button
								ref={attachTrigger}
								aria-haspopup="dialog"
								onClick={() => {
									setTaskSearch("");
									setTaskId("");
									setTaskLabel("");
									setRationale("");
									attach.reset();
									setAttachOpen(true);
								}}
							>
								Add a Work Item
							</Button>
						</SectionActions>
					</SectionHeader>
					<DataTable
						data={itemRows}
						columns={itemColumns}
						rowKey="id"
						emptyTitle="No Work Items yet"
						emptyMessage="Use Add a Work Item above to link the first one."
						scrollLabel="Work Items in this work group"
						tableClassName="table-fixed min-w-[36rem]"
						rowActions={itemActions}
						rowActionsLabel={(row) => `Actions for ${row.title}`}
						collectionLabel="Work Items in this work group"
						collectionItem={(row) => (
							<li className="flex min-w-0 items-start" data-case-task>
								<Link
									variant="collection"
									href={`/work/items/${row.workItemId}`}
									className="min-w-0 flex-1 flex-col items-start! gap-1 py-3 ps-4 pe-2"
								>
									<span className="font-medium wrap-anywhere">{row.title}</span>
									{row.state ? (
										<span className="flex flex-wrap items-center gap-2">
											<Badge
												variant={WORK_ITEM_STATE_VARIANTS[row.state]}
												data-work-item-state={row.state}
											>
												{WORK_ITEM_STATE_LABELS[row.state]}
											</Badge>
										</span>
									) : null}
									{row.rationale ? (
										<Text
											as="span"
											role="label"
											tone="secondary"
											className="wrap-anywhere"
										>
											{row.rationale}
										</Text>
									) : null}
								</Link>
								<span className="shrink-0 pe-2 pt-3">
									<RowActionsMenu label={`Actions for ${row.title}`}>
										{itemActions(row)}
									</RowActionsMenu>
								</span>
							</li>
						)}
					/>
					<PageControls
						hasPrevious={itemPaging.hasPrevious}
						hasNext={Boolean(query.data.items.nextCursor)}
						onPrevious={itemPaging.reset}
						onBack={itemPaging.previous}
						onNext={() => {
							if (query.data.items.nextCursor)
								itemPaging.next(query.data.items.nextCursor);
						}}
					/>
				</PageSection>
			) : (
				<PageSection aria-label="Comments" data-epic-comments>
					<SectionHeader>
						<SectionHeading>
							<SectionTitle>Comments</SectionTitle>
							<SectionDescription>
								Decisions and notes about this work group.
							</SectionDescription>
						</SectionHeading>
					</SectionHeader>
					<form
						className="grid gap-3"
						data-epic-comment-form
						onSubmit={(event) => {
							event.preventDefault();
							const body = comment.trim();
							if (body && !addComment.isPending) addComment.mutate(body);
						}}
					>
						<Textarea
							aria-label="Add a comment"
							placeholder="Share an update or note a decision"
							value={comment}
							maxLength={10_000}
							disabled={addComment.isPending}
							onChange={(event) => setComment(event.target.value)}
						/>
						<div>
							<Button
								type="submit"
								disabled={!comment.trim() || addComment.isPending}
							>
								{addComment.isPending ? "Posting…" : "Post comment"}
							</Button>
						</div>
						<MutationError error={addComment.error} />
					</form>
					{query.data.notes.length ? (
						<Collection
							aria-label="Comments"
							className="[&>li]:px-4 [&>li]:py-3"
						>
							{query.data.notes.map((note) => (
								<li
									className="min-w-0 space-y-1"
									key={note.id}
									data-epic-comment
								>
									<div className="flex min-w-0 flex-wrap items-center gap-x-2">
										<OperationActor
											type={note.authorType}
											id={note.authorId ?? "system"}
										/>
										<Text as="span" role="label" tone="secondary">
											<time
												dateTime={note.createdAt}
												title={absoluteTime(note.createdAt)}
											>
												{absoluteDate(note.createdAt)}
											</time>
										</Text>
									</div>
									<Text
										as="p"
										role="body"
										className="whitespace-pre-wrap break-words"
									>
										{note.body}
									</Text>
								</li>
							))}
						</Collection>
					) : (
						<Text tone="secondary">
							No comments yet. Write the first one above.
						</Text>
					)}
				</PageSection>
			)}
			<Dialog
				open={attachOpen}
				onOpenChange={(open) => {
					if (!attach.isPending) setAttachOpen(open);
				}}
			>
				<DialogContent size="sm" finalFocus={attachTrigger}>
					<DialogHeader>
						<DialogTitle>Add a Work Item</DialogTitle>
						<DialogDescription>
							Choose a Work Item from this project or search by title.
						</DialogDescription>
					</DialogHeader>
					<form
						className="grid gap-3"
						data-attach-task-form
						onSubmit={(event) => {
							event.preventDefault();
							if (taskId && !attach.isPending) attach.mutate();
						}}
					>
						<OperationPicker
							label="Choose a Work Item"
							options={taskOptions}
							status={
								tasksPending ? "loading" : tasksFailed ? "error" : "ready"
							}
							onRetry={() => void refetchTasks()}
							value={taskId}
							selectedLabel={taskLabel}
							onSearch={setTaskSearch}
							onSelect={(id) => {
								setTaskId(id);
								setTaskLabel(
									taskOptions.find((option) => option.value === id)?.label ??
										"",
								);
							}}
						/>
						<Input
							aria-label="Why it belongs here (optional)"
							placeholder="Why it belongs here (optional)"
							value={rationale}
							onChange={(event) => setRationale(event.target.value)}
						/>
						<MutationError error={attach.error} />
						<DialogFooter>
							<Button
								type="button"
								variant="outline"
								disabled={attach.isPending}
								onClick={() => setAttachOpen(false)}
							>
								Cancel
							</Button>
							<Button type="submit" disabled={!taskId || attach.isPending}>
								{attach.isPending ? "Adding…" : "Add Work Item"}
							</Button>
						</DialogFooter>
					</form>
				</DialogContent>
			</Dialog>
			<MoveEpicToProject
				open={moveOpen}
				onOpenChange={setMoveOpen}
				currentProjectId={record.projectId}
				projectOptions={projectOptions}
				isPending={move.isPending}
				error={move.error}
				onMove={(projectId, onDone) =>
					move.mutate(projectId, { onSuccess: onDone })
				}
			/>
			<ConfirmDialog
				open={removeOpen}
				onOpenChange={setRemoveOpen}
				title="Remove from work group"
				description={`Remove "${removeTarget?.title ?? "this Work Item"}" from this work group? The Work Item and its history stay.`}
				confirmLabel="Remove"
				pendingLabel="Removing…"
				destructive
				isPending={detach.isPending}
				error={detach.error}
				onConfirm={() => {
					if (removeTarget)
						detach.mutate(removeTarget.workItemId, {
							onSuccess: () => setRemoveOpen(false),
						});
				}}
			/>
		</DetailLayout>
	);
}
