import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { WorkItem } from "@tedix/api-contract/schemas/work-item-record";
import { dayIn, moveDay } from "@tedix/api-contract/utils/task-repeat";
import { useState } from "react";
import { Button } from "@/components/kumo/button";
import { DateOnlyPicker } from "@/components/kumo/date-picker";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	DialogTrigger,
} from "@/components/kumo/dialog";
import { Label } from "@/components/kumo/label";
import { Text } from "@/components/kumo/text";
import { toast } from "@/components/kumo/toast";
import { TaskRepeatField } from "@/components/task-repeat-field";
import { osApi } from "@/lib/api";
import { osTimeZone } from "@/lib/format";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery } from "@/lib/os-query-options";
import {
	chosenRepeat,
	NO_REPEAT,
	type RepeatChoice,
} from "@/lib/task-repeat-words";
import { workDate } from "@/lib/work-detail";

/** Has the tedi that did a finished task do it again on set days. */
export function RepeatTaskDialog({
	item,
	tediName,
}: {
	item: WorkItem;
	tediName: string;
}) {
	const [open, setOpen] = useState(false);
	const client = useQueryClient();
	const save = useMutation({
		mutationFn: (rule: {
			repeats: NonNullable<ReturnType<typeof chosenRepeat>>;
			dueDate: string;
		}) => osApi.workItems.repeat({ id: item.id, ...rule }),
		onSuccess: (next) => {
			setOpen(false);
			toast.success("The task repeats now", {
				description: `${tediName} does it next on ${workDate(next.dueDate!)}.`,
			});
			return Promise.all([
				client.invalidateQueries({ queryKey: osQuery.workItems.key() }),
				client.invalidateQueries({
					queryKey: osQuery.osWorkspaces.schedules.key(),
				}),
			]);
		},
	});
	return (
		<Dialog
			open={open}
			onOpenChange={(next) => {
				if (save.isPending) return;
				if (next) save.reset();
				setOpen(next);
			}}
		>
			<DialogTrigger render={<Button size="sm" variant="secondary" />}>
				Repeat this task
			</DialogTrigger>
			<DialogContent size="sm" showCloseButton={!save.isPending}>
				<RepeatForm
					tediName={tediName}
					saving={save.isPending}
					error={
						save.isError
							? errorMessage(
									save.error,
									"The task could not be set to repeat. Try again.",
								)
							: null
					}
					onSave={save.mutate}
					onCancel={() => setOpen(false)}
				/>
			</DialogContent>
		</Dialog>
	);
}

function RepeatForm({
	tediName,
	saving,
	error,
	onSave,
	onCancel,
}: {
	tediName: string;
	saving: boolean;
	error: string | null;
	onSave: (rule: {
		repeats: NonNullable<ReturnType<typeof chosenRepeat>>;
		dueDate: string;
	}) => void;
	onCancel: () => void;
}) {
	const [today] = useState(() =>
		dayIn(
			osTimeZone() ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
			new Date(),
		),
	);
	const [choice, setChoice] = useState<RepeatChoice>({
		...NO_REPEAT,
		mode: "weekly",
	});
	const [dueDate, setDueDate] = useState(() => moveDay(today, 7));
	const repeats = chosenRepeat(choice, dueDate);
	const past = dueDate !== "" && dueDate < today;
	return (
		<form
			className="contents"
			onSubmit={(event) => {
				event.preventDefault();
				if (repeats && dueDate && !past && !saving)
					onSave({ repeats, dueDate });
			}}
		>
			<DialogHeader>
				<DialogTitle>Repeat this task</DialogTitle>
				<DialogDescription>
					{tediName} does it again on the days you choose, with {tediName}’s own
					permissions. Each run is a new task with its own result.
				</DialogDescription>
			</DialogHeader>
			<div className="grid gap-1">
				<Label htmlFor="repeat-task-next-run">Next run</Label>
				<DateOnlyPicker
					id="repeat-task-next-run"
					aria-label="Next run"
					value={dueDate}
					onChange={setDueDate}
					disabled={saving}
				/>
			</div>
			<TaskRepeatField
				choice={choice}
				dueDate={dueDate}
				always
				disabled={saving}
				onChange={setChoice}
			/>
			{past ? (
				<Text role="label" tone="error">
					Choose today or a later day for the next run.
				</Text>
			) : null}
			<Text role="label" tone="secondary">
				A run starts by itself soon after midnight on its day and can use Tedix
				credits. You can pause it at any time in Skills &gt; Schedules.
			</Text>
			{error ? (
				<div role="alert">
					<Text role="label" tone="error">
						{error}
					</Text>
				</div>
			) : null}
			<DialogFooter>
				<Button
					type="button"
					variant="secondary"
					disabled={saving}
					onClick={onCancel}
				>
					Cancel
				</Button>
				<Button type="submit" disabled={saving || !repeats || !dueDate || past}>
					{saving ? "Saving…" : "Repeat task"}
				</Button>
			</DialogFooter>
		</form>
	);
}
