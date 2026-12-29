import type { WorkCaseDetailSchema } from "@tedix/api-contract/schemas/work-cases";
import { useMutation } from "@tanstack/react-query";
import { useRef, useState } from "react";
import type { output } from "zod";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { DataTable, type TableColumn } from "@/components/kumo/data-table";
import { RowActionsMenu } from "@/components/kumo/row-actions-menu";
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
	PageSection,
	SectionActions,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import {
	WORK_ITEM_STATE_LABELS,
	WORK_ITEM_STATE_VARIANTS,
	type WorkItemState,
} from "@/components/work-item-state";
import { osApi } from "@/lib/api";
import {
	useCaseItemDetails,
	useCaseItemOptions,
} from "./work-case-item-queries";
import {
	MutationError,
	PageControls,
	useCursorPaging,
} from "./work-operations-shared";
import { OperationPicker } from "./operation-picker";

type CaseItemRow = {
	id: string;
	workItemId: string;
	title: string;
	state: WorkItemState | null;
	rationale: string | null;
};

type ItemPaging = ReturnType<typeof useCursorPaging<string>>;

export function useWorkCaseItems({
	caseId,
	detail,
	paging,
	refresh,
}: {
	caseId: string;
	detail: output<typeof WorkCaseDetailSchema> | undefined;
	paging: ItemPaging;
	refresh: () => Promise<unknown>;
}) {
	const items = detail?.items.data ?? [];
	const attachedIds = items.map((item) => item.workItemId);
	const taskDetails = useCaseItemDetails(attachedIds);
	const [attachOpen, setAttachOpen] = useState(false);
	const [taskSearch, setTaskSearch] = useState("");
	const [taskId, setTaskId] = useState("");
	const [taskLabel, setTaskLabel] = useState("");
	const [rationale, setRationale] = useState("");
	const taskOptions = useCaseItemOptions(
		detail?.workCase.projectId ?? null,
		taskSearch,
		new Set(attachedIds),
	);
	const attach = useMutation({
		mutationFn: () =>
			osApi.workItems.attachCaseWorkItem({
				caseId,
				workItemId: taskId,
				...(rationale.trim() ? { rationale: rationale.trim() } : {}),
			}),
		onSuccess: async () => {
			paging.reset();
			await refresh();
			setAttachOpen(false);
		},
	});
	const detach = useMutation({
		mutationFn: (workItemId: string) =>
			osApi.workItems.detachCaseWorkItem({ caseId, workItemId }),
		onSuccess: async () => {
			paging.reset();
			await refresh();
		},
	});
	const [removeOpen, setRemoveOpen] = useState(false);
	const [removeTarget, setRemoveTarget] = useState<CaseItemRow | null>(null);
	const rows: CaseItemRow[] = items.map((item) => ({
		id: item.id,
		workItemId: item.workItemId,
		title: taskDetails.get(item.workItemId)?.title ?? "Task",
		state: taskDetails.get(item.workItemId)?.state ?? null,
		rationale: item.rationale,
	}));

	return {
		rows,
		paging,
		nextCursor: detail?.items.nextCursor,
		attach,
		attachOpen,
		setAttachOpen,
		openAttach() {
			setTaskSearch("");
			setTaskId("");
			setTaskLabel("");
			setRationale("");
			attach.reset();
			setAttachOpen(true);
		},
		taskId,
		taskLabel,
		taskOptions,
		setTaskSearch,
		selectTask(id: string) {
			setTaskId(id);
			setTaskLabel(
				taskOptions.options.find((option) => option.value === id)?.label ?? "",
			);
		},
		rationale,
		setRationale,
		detach,
		removeOpen,
		setRemoveOpen,
		removeTarget,
		openRemove(row: CaseItemRow) {
			setRemoveTarget(row);
			detach.reset();
			setRemoveOpen(true);
		},
	};
}

function CaseItemStatus({ state }: { state: WorkItemState }) {
	return (
		<Badge
			variant={WORK_ITEM_STATE_VARIANTS[state]}
			data-work-item-state={state}
		>
			{WORK_ITEM_STATE_LABELS[state]}
		</Badge>
	);
}

const itemColumns: TableColumn<CaseItemRow>[] = [
	{
		header: "Task",
		accessor: (row) => (
			<Link
				variant="record"
				href={`/work/items/${row.workItemId}`}
				className="wrap-anywhere"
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
			row.state ? <CaseItemStatus state={row.state} /> : null,
	},
	{
		header: "Why it belongs here",
		accessor: (row) => row.rationale ?? "",
		cellClassName: "whitespace-normal wrap-anywhere",
	},
];

export function WorkCaseItems({
	items,
	visible,
	canManage,
}: {
	items: ReturnType<typeof useWorkCaseItems>;
	visible: boolean;
	canManage: boolean;
}) {
	const attachTrigger = useRef<HTMLButtonElement>(null);
	const { attach, detach, paging, nextCursor, taskOptions, removeTarget } =
		items;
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
					onClick={() => items.openRemove(row)}
				>
					Remove from work group
				</DropdownMenuItem>
			) : null}
		</>
	);

	return (
		<>
			{visible && (
				<PageSection aria-label="Tasks in this work group">
					<SectionHeader>
						<SectionHeading>
							<SectionTitle>Tasks ({items.rows.length})</SectionTitle>
						</SectionHeading>
						<SectionActions>
							<Button
								ref={attachTrigger}
								aria-haspopup="dialog"
								onClick={items.openAttach}
							>
								Add a task
							</Button>
						</SectionActions>
					</SectionHeader>
					<DataTable
						data={items.rows}
						columns={itemColumns}
						rowKey="id"
						emptyTitle="No tasks yet"
						emptyMessage="Use Add a task above to link the first one."
						scrollLabel="Tasks in this work group"
						tableClassName="table-fixed min-w-[36rem]"
						rowActions={itemActions}
						rowActionsLabel={(row) => `Actions for ${row.title}`}
						collectionLabel="Tasks in this work group"
						collectionItem={(row) => (
							<li className="flex min-w-0 items-start" data-case-task>
								<Link
									variant="collection"
									href={`/work/items/${row.workItemId}`}
									className="min-w-0 flex-1 flex-col items-start! gap-1 py-3 ps-4 pe-2"
								>
									<Text as="span" className="wrap-anywhere">
										{row.title}
									</Text>
									{row.state ? (
										<span className="flex flex-wrap items-center gap-2">
											<CaseItemStatus state={row.state} />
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
						hasPrevious={paging.hasPrevious}
						hasNext={Boolean(nextCursor)}
						onPrevious={paging.reset}
						onBack={paging.previous}
						onNext={() => {
							if (nextCursor) paging.next(nextCursor);
						}}
					/>
				</PageSection>
			)}
			<Dialog
				open={items.attachOpen}
				onOpenChange={(open) => {
					if (!attach.isPending) items.setAttachOpen(open);
				}}
			>
				<DialogContent size="sm" finalFocus={attachTrigger}>
					<DialogHeader>
						<DialogTitle>Add a task</DialogTitle>
						<DialogDescription>
							Choose a task from this project or search by title.
						</DialogDescription>
					</DialogHeader>
					<form
						className="grid gap-3"
						data-attach-task-form
						onSubmit={(event) => {
							event.preventDefault();
							if (items.taskId && !attach.isPending) attach.mutate();
						}}
					>
						<OperationPicker
							label="Choose a task"
							options={taskOptions.options}
							status={
								taskOptions.isPending
									? "loading"
									: taskOptions.isError
										? "error"
										: "ready"
							}
							onRetry={() => void taskOptions.refetch()}
							value={items.taskId}
							selectedLabel={items.taskLabel}
							onSearch={items.setTaskSearch}
							onSelect={items.selectTask}
						/>
						<Input
							aria-label="Why it belongs here (optional)"
							placeholder="Why it belongs here (optional)"
							value={items.rationale}
							onChange={(event) => items.setRationale(event.target.value)}
						/>
						<MutationError error={attach.error} />
						<DialogFooter>
							<Button
								type="button"
								variant="outline"
								disabled={attach.isPending}
								onClick={() => items.setAttachOpen(false)}
							>
								Cancel
							</Button>
							<Button
								type="submit"
								disabled={!items.taskId || attach.isPending}
							>
								{attach.isPending ? "Adding…" : "Add task"}
							</Button>
						</DialogFooter>
					</form>
				</DialogContent>
			</Dialog>
			<ConfirmDialog
				open={items.removeOpen}
				onOpenChange={items.setRemoveOpen}
				title="Remove from work group"
				description={`Remove "${removeTarget?.title ?? "this task"}" from this work group? The task and its history stay.`}
				confirmLabel="Remove"
				pendingLabel="Removing…"
				destructive
				isPending={detach.isPending}
				error={detach.error}
				onConfirm={() => {
					if (removeTarget)
						detach.mutate(removeTarget.workItemId, {
							onSuccess: () => items.setRemoveOpen(false),
						});
				}}
			/>
		</>
	);
}
