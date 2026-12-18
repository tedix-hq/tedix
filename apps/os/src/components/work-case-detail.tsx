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
	PageSection,
	SectionActions,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { Textarea } from "@/components/kumo/textarea";
import { EpicDelivery } from "@/components/work-case-badges";
import { useProjectNames } from "@/components/work-case-forms";
import {
	WorkCaseMoveDialog,
	WorkCaseStage,
	useWorkCaseActions,
} from "@/components/work-case-actions";
import {
	WorkCaseFailure,
	WorkCaseLayout,
	WorkCasePending,
} from "@/components/work-case-layout";
import {
	EpicProgress,
	EpicTimeline,
	useTaskOptions,
	useTaskStates,
	useTaskTitles,
} from "@/components/work-case-progress";
import {
	WORK_ITEM_STATE_LABELS,
	WORK_ITEM_STATE_VARIANTS,
	type WorkItemState,
} from "@/components/work-item-state";
import { WorkReadFailure } from "@/components/work-surface-primitives";
import { osApi } from "@/lib/api";
import { useOsFormattingPreferences } from "@/lib/format";
import { osQueryKeys } from "@/lib/os-query-options";
import { workCaseDetailQueryOptions } from "@/lib/query-options/work";
import { absoluteDate, absoluteTime } from "@/lib/time";
import { useDocumentTitle } from "@/lib/use-document-title";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import type { WorkCaseTab } from "@/lib/work-route-search";
import {
	MutationError,
	OperationActor,
	OperationPicker,
	PageControls,
	useCursorPaging,
} from "./work-operations-shared";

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
	const actions = useWorkCaseActions(
		caseId,
		query.data?.workCase.version,
		refresh,
	);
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
	const canManage = authority?.role === "owner" || authority?.role === "admin";
	const detach = useMutation({
		mutationFn: (workItemId: string) =>
			osApi.workItems.detachCaseWorkItem({ caseId, workItemId }),
		onSuccess: async () => {
			itemPaging.reset();
			await refresh();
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
	const [removeOpen, setRemoveOpen] = useState(false);
	const [removeTarget, setRemoveTarget] = useState<CaseItemRow | null>(null);
	useDocumentTitle(
		query.data ? `${query.data.workCase.title} · Work` : "Work group",
	);
	if (query.isPending) return <WorkCasePending />;
	if (query.isError || !query.data)
		return (
			<WorkCaseFailure>
				<WorkReadFailure
					title="Work group unavailable"
					error={query.error}
					onRetry={() => query.refetch({ cancelRefetch: false })}
					retrying={query.isFetching}
				/>
			</WorkCaseFailure>
		);
	const { workCase: record } = query.data;
	const { delivery, setMoveOpen } = actions;
	const itemRows: CaseItemRow[] = query.data.items.data.map((item) => ({
		id: item.id,
		workItemId: item.workItemId,
		title: taskDetails.get(item.workItemId)?.title ?? "Work Item",
		state: taskStates.get(item.workItemId) ?? null,
		rationale: item.rationale,
	}));
	const projectName = record.projectId ? projects.get(record.projectId) : null;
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
			{canManage ? (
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
		<WorkCaseLayout
			detail={query.data}
			projectName={projectName}
			tab={tab}
			onTabChange={onTabChange}
			onMove={canManage ? () => setMoveOpen(true) : undefined}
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
					<WorkCaseStage
						stage={record.stage}
						canReopen={canManage}
						actions={actions}
					/>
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
			<WorkCaseMoveDialog
				currentProjectId={record.projectId}
				actions={actions}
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
		</WorkCaseLayout>
	);
}
