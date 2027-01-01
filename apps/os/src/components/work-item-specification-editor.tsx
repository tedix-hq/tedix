import type { WorkItem } from "@tedix/api-contract/schemas/work-item-record";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { taskRepeat, tediRepeat } from "@tedix/api-contract/utils/task-repeat";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Alert, AlertDescription } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import {
	Collapsible,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
} from "@/components/kumo/collapsible";
import { Input } from "@/components/kumo/input";
import { DateOnlyPicker } from "@/components/kumo/date-picker";
import { Label } from "@/components/kumo/label";
import {
	Select,
	SelectTrigger,
	SelectValue,
	SelectContent,
	SelectItem,
} from "@/components/kumo/select";
import { Text } from "@/components/kumo/text";
import { Textarea } from "@/components/kumo/textarea";
import { TaskRepeatField } from "@/components/task-repeat-field";
import { TaskWorkspaceField } from "@/components/task-workspace-field";
import { ProjectGoalField } from "@/components/project-goal-field";
import { TASK_DETAILS_ROOM_KEY } from "@/collab/protocol";
import { osApi } from "@/lib/api";
import { errorMessage, isConflictError } from "@/lib/orpc-error";
import { sentenceCase } from "@/lib/format";
import { osQuery } from "@/lib/os-query-options";
import { workItemDetailQueryOptions } from "@/lib/query-options/work-detail";
import { useCollabDoc } from "@/lib/use-collab-doc";
import {
	chosenRepeat,
	type RepeatChoice,
	repeatChoice,
} from "@/lib/task-repeat-words";
import {
	describedDoneWhen,
	workCalendarDay,
	workStartDay,
} from "@/lib/work-detail";

export function WorkItemSpecificationEditor({
	item,
	mayChangeDates = true,
	mayChangeDoneWhen = false,
	maySetRepeat = mayChangeDoneWhen,
	tediRunActive = false,
}: {
	item: WorkItem;
	/** Members may change the wording and priority, but not dates. */
	mayChangeDates?: boolean;
	mayChangeDoneWhen?: boolean;
	maySetRepeat?: boolean;
	tediRunActive?: boolean;
}) {
	const [open, setOpen] = useState(false);
	const { participants } = useCollabDoc({
		workItemId: item.id,
		docKey: TASK_DETAILS_ROOM_KEY,
		enabled: open,
		canonical: null,
	});
	const editors = participants.filter((person) => !person.isSelf);
	const [title, setTitle] = useState(item.title);
	const [description, setDescription] = useState(item.description ?? "");
	const [doneWhen, setDoneWhen] = useState(describedDoneWhen(item) ?? "");
	const [priority, setPriority] = useState(item.priority);
	const [savedWorkspaceId, setSavedWorkspaceId] = useState(
		item.workspaceId ?? null,
	);
	const [workspaceId, setWorkspaceId] = useState<string | null>();
	const [savedDueDate, setSavedDueDate] = useState(item.dueDate);
	const [dueDate, setDueDate] = useState<string>();
	const [savedStart, setSavedStart] = useState(item.startAt);
	const [start, setStart] = useState<string>();
	// The version the field values came from. Saves send it, not item.version,
	// so a refetch after someone else's edit cannot make stale values pass the
	// server's compare-and-swap.
	const [baseVersion, setBaseVersion] = useState(item.version);
	const saved = repeatChoice(taskRepeat(item.metadata));
	const [repeat, setRepeat] = useState<RepeatChoice>();
	const [edited, setEdited] = useState(false);
	const byTedi = tediRepeat(item) !== null;
	const mayRepeat =
		maySetRepeat &&
		(byTedi || !item.executorType || item.executorType === "human") &&
		!item.handedInAt;
	const chosen =
		repeat && chosenRepeat(repeat, dueDate ?? workCalendarDay(savedDueDate));
	const repeatMissing = repeat !== undefined && chosen === undefined;
	const client = useQueryClient();
	const showDoneWhen =
		mayChangeDoneWhen &&
		item.disposition === "accepted" &&
		!!item.acceptanceContract;
	const save = useMutation({
		mutationFn: async () => {
			const requestedDueDate =
				dueDate === undefined ? undefined : dueDate || null;
			const requestedWorkspace =
				workspaceId === savedWorkspaceId ? undefined : workspaceId;
			const updated = await osApi.workItems.updateSpecification({
				id: item.id,
				title: title.trim(),
				description,
				...(showDoneWhen &&
				doneWhen.trim() &&
				doneWhen.trim() !== item.acceptanceContract?.doneLooksLike
					? { doneLooksLike: doneWhen.trim() }
					: // An undescribed result is saved as the title, so it follows it.
						showDoneWhen &&
						  !doneWhen.trim() &&
						  title.trim() !== item.title.trim()
						? { doneLooksLike: title.trim() }
						: {}),
				priority,
				...(requestedWorkspace !== undefined
					? { workspaceId: requestedWorkspace }
					: {}),
				...(requestedDueDate !== undefined
					? { dueDate: requestedDueDate }
					: {}),
				...(start !== undefined
					? { startAt: start ? `${start}T00:00:00.000Z` : null }
					: {}),
				...(chosen !== undefined ? { planning: { repeats: chosen } } : {}),
				expectedWorkItemVersion: baseVersion,
			});
			if (
				requestedDueDate !== undefined &&
				requestedDueDate !==
					(updated.dueDate === null ? null : workCalendarDay(updated.dueDate))
			)
				throw new Error("The due date could not be saved. Try again.");
			if (
				requestedWorkspace !== undefined &&
				updated.workspaceId !== requestedWorkspace
			)
				throw new Error("The workspace could not be saved. Try again.");
			const agentUsesEarlierText =
				tediRunActive &&
				(updated.title !== item.title ||
					(updated.description ?? "") !== (item.description ?? "") ||
					updated.acceptanceContract?.doneLooksLike !==
						item.acceptanceContract?.doneLooksLike);
			return { updated, agentUsesEarlierText };
		},
		onError: (error) => {
			if (isConflictError(error))
				return client.invalidateQueries({
					queryKey: workItemDetailQueryOptions(item.id).queryKey,
					exact: true,
				});
		},
		onSuccess: ({ updated }) => {
			setBaseVersion(updated.version);
			setDoneWhen(describedDoneWhen(updated) ?? "");
			setSavedWorkspaceId(updated.workspaceId ?? null);
			setWorkspaceId(undefined);
			setSavedDueDate(updated.dueDate);
			setDueDate(undefined);
			setSavedStart(updated.startAt);
			setStart(undefined);
			setRepeat(undefined);
			setEdited(false);
			return client.invalidateQueries({
				queryKey: osQuery.workItems.key(),
			});
		},
	});
	const changedElsewhere = item.version > baseVersion && !save.isPending;
	const refusedSave = isConflictError(save.error);
	const conflictData =
		isRecord(save.error) && isRecord(save.error.data) ? save.error.data : null;
	const savedByName =
		refusedSave && typeof conflictData?.savedByName === "string"
			? conflictData.savedByName
			: null;
	const showLatest = () => {
		setTitle(item.title);
		setDescription(item.description ?? "");
		setDoneWhen(describedDoneWhen(item) ?? "");
		setPriority(item.priority);
		setSavedWorkspaceId(item.workspaceId ?? null);
		setWorkspaceId(undefined);
		setSavedDueDate(item.dueDate);
		setDueDate(undefined);
		setSavedStart(item.startAt);
		setStart(undefined);
		setRepeat(undefined);
		setBaseVersion(item.version);
		setEdited(false);
	};
	// Nothing typed yet, so there is nothing to lose by following the task.
	if (changedElsewhere && !edited && !save.isError) showLatest();
	const loadLatest = () => {
		showLatest();
		save.reset();
	};
	return (
		<Collapsible open={open} onOpenChange={setOpen}>
			<CollapsibleDefaultTrigger>Edit task details</CollapsibleDefaultTrigger>
			<CollapsibleDefaultContent>
				{open && item.projectId && (
					<ProjectGoalField
						key={item.projectId}
						projectId={item.projectId}
						disabled={save.isPending}
					/>
				)}
				<form
					className="grid gap-3 py-3"
					onChange={() => setEdited(true)}
					onSubmit={(event) => {
						event.preventDefault();
						if (title.trim() && !repeatMissing && !save.isPending)
							save.mutate();
					}}
				>
					<div role="status" className="min-w-0">
						{editors.length > 0 ? (
							<Text
								as="p"
								role="label"
								tone="secondary"
								className="wrap-anywhere"
							>
								Also editing:{" "}
								{editors.map((person) => person.displayName).join(", ")}
							</Text>
						) : null}
					</div>
					<Label htmlFor={`work-title-${item.id}`}>
						<span id={`work-title-label-${item.id}`}>Title</span>
					</Label>
					<Input
						id={`work-title-${item.id}`}
						aria-labelledby={`work-title-label-${item.id}`}
						value={title}
						onChange={(event) => setTitle(event.target.value)}
						maxLength={500}
						required
						disabled={save.isPending}
					/>
					<Label htmlFor={`work-description-${item.id}`}>
						<span id={`work-description-label-${item.id}`}>Description</span>
					</Label>
					<Textarea
						id={`work-description-${item.id}`}
						aria-labelledby={`work-description-label-${item.id}`}
						value={description}
						onChange={(event) => setDescription(event.target.value)}
						maxLength={10000}
						disabled={save.isPending}
					/>
					{showDoneWhen && (
						<>
							<Label htmlFor={`work-done-when-${item.id}`}>Done when</Label>
							<Textarea
								id={`work-done-when-${item.id}`}
								value={doneWhen}
								onChange={(event) => setDoneWhen(event.target.value)}
								maxLength={2000}
								required={Boolean(describedDoneWhen(item))}
								disabled={save.isPending}
							/>
						</>
					)}
					<Label htmlFor={`work-priority-${item.id}`}>
						<span id={`work-priority-label-${item.id}`}>Priority</span>
					</Label>
					<Select
						value={priority}
						items={{
							low: "Low",
							normal: "Normal",
							high: "High",
							urgent: "Urgent",
						}}
						onValueChange={(value) => {
							if (!value) return;
							setPriority(value);
							setEdited(true);
						}}
						disabled={save.isPending}
					>
						<SelectTrigger
							id={`work-priority-${item.id}`}
							aria-labelledby={`work-priority-label-${item.id}`}
						>
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							{(["low", "normal", "high", "urgent"] as const).map((value) => (
								<SelectItem key={value} value={value}>
									{sentenceCase(value)}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
					<TaskWorkspaceField
						value={workspaceId === undefined ? savedWorkspaceId : workspaceId}
						onChange={(value) => {
							setWorkspaceId(value);
							setEdited(true);
						}}
						disabled={save.isPending}
					/>
					{mayChangeDates && (
						<>
							<Label htmlFor={`work-due-date-${item.id}`}>Due date</Label>
							<DateOnlyPicker
								id={`work-due-date-${item.id}`}
								aria-label="Due date"
								placeholder="No due date"
								value={dueDate ?? workCalendarDay(savedDueDate)}
								onChange={(value) => {
									setDueDate(value);
									setEdited(true);
								}}
								disabled={save.isPending}
							/>
							{/* A tedi's repeating task starts on its due day. */}
							{byTedi ? null : (
								<>
									<Label htmlFor={`work-start-date-${item.id}`}>
										Start date
									</Label>
									<DateOnlyPicker
										id={`work-start-date-${item.id}`}
										aria-label="Start date"
										placeholder="No start date"
										value={start ?? workStartDay(savedStart)}
										onChange={(value) => {
											setStart(value);
											setEdited(true);
										}}
										disabled={save.isPending}
									/>
								</>
							)}
						</>
					)}
					{mayRepeat && (
						<TaskRepeatField
							choice={repeat ?? saved}
							always={byTedi}
							dueDate={dueDate ?? workCalendarDay(savedDueDate)}
							disabled={save.isPending}
							onChange={(next) => {
								setRepeat(next);
								setEdited(true);
							}}
						/>
					)}
					{changedElsewhere || refusedSave ? (
						<Alert variant="warning">
							<AlertDescription>
								{savedByName
									? `${savedByName} saved changes to this task before your save.`
									: "Someone else saved changes to this task."}{" "}
								{changedElsewhere
									? "Copy any edits you want to keep before loading the latest details; loading replaces what's in this form."
									: "Your edits are still in this form."}
							</AlertDescription>
							{changedElsewhere ? (
								<Button type="button" variant="secondary" onClick={loadLatest}>
									Load latest details
								</Button>
							) : null}
						</Alert>
					) : null}
					{save.error && !refusedSave ? (
						<Alert variant="destructive">
							<AlertDescription>
								{errorMessage(
									save.error,
									"The task details could not be saved. Try again.",
								)}
							</AlertDescription>
						</Alert>
					) : null}
					{save.isSuccess && !changedElsewhere ? (
						<Text as="p" role="label" tone="secondary" aria-live="polite">
							Task details saved.
							{save.data.agentUsesEarlierText
								? " The agent is working from the earlier task text."
								: null}
						</Text>
					) : null}
					<Button
						type="submit"
						disabled={!title.trim() || repeatMissing || save.isPending}
					>
						{save.isPending ? "Saving…" : "Save task details"}
					</Button>
				</form>
			</CollapsibleDefaultContent>
		</Collapsible>
	);
}
