import { errorMessage, isConflictError } from "../lib/orpc-error";
import type { WorkItem } from "@tedix/api-contract/schemas/work-item-record";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Button } from "@/components/kumo/button";
import { DateOnlyPicker } from "@/components/kumo/date-picker";
import {
	Dialog,
	DialogContent,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	DialogDescription,
} from "@/components/kumo/dialog";
import { Label } from "@/components/kumo/label";
import { Input } from "@/components/kumo/input";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";
import { osQuery } from "@/lib/os-query-options";
import { workStartDay } from "@/lib/work-detail";

export function ScheduleDialog({
	item,
	close,
}: {
	item: WorkItem;
	close: () => void;
}) {
	const queryClient = useQueryClient();
	const [start, setStart] = useState(workStartDay(item.startAt));
	const [duration, setDuration] = useState(
		item.durationDays?.toString() ?? "1",
	);
	const refresh = () =>
		queryClient.invalidateQueries({ queryKey: osQuery.workItems.key() });
	const save = useMutation({
		mutationFn: () =>
			osApi.workItems.updateSpecification({
				id: item.id,
				expectedWorkItemVersion: item.version,
				startAt: start ? `${start}T00:00:00.000Z` : null,
				durationDays: duration ? Number(duration) : null,
			}),
		onSuccess: async () => {
			await refresh();
			close();
		},
		onError: refresh,
	});
	const conflict = isConflictError(save.error);
	const saveDisabled = save.isPending || conflict;
	const clearRetryableError = () => {
		if (save.isError && !conflict) save.reset();
	};
	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open) close();
			}}
		>
			<DialogContent size="sm">
				<DialogHeader>
					<DialogTitle>Schedule work</DialogTitle>
					<DialogDescription>{item.title}</DialogDescription>
				</DialogHeader>
				<form
					className="grid gap-4"
					onSubmit={(event) => {
						event.preventDefault();
						if (!saveDisabled) save.mutate();
					}}
				>
					<div className="grid gap-1">
						<Label htmlFor="work-start-date">Start date</Label>
						<DateOnlyPicker
							id="work-start-date"
							aria-label="Start date"
							value={start}
							onChange={(value) => {
								setStart(value);
								clearRetryableError();
							}}
						/>
					</div>
					<div className="grid gap-1">
						<Label htmlFor="work-duration-days">Duration in days</Label>
						<Input
							id="work-duration-days"
							type="number"
							min={1}
							max={3650}
							step={1}
							value={duration}
							onChange={(event) => {
								setDuration(event.target.value);
								clearRetryableError();
							}}
						/>
					</div>
					{save.isError ? (
						<div className="grid gap-2">
							<Text tone="error">
								{errorMessage(
									save.error,
									"Your changes could not be saved. Try again.",
								)}
							</Text>
							{conflict ? (
								<Button
									type="button"
									variant="secondary"
									onClick={async () => {
										await refresh();
										close();
									}}
								>
									Reload latest
								</Button>
							) : null}
						</div>
					) : null}
					<DialogFooter>
						<Button
							loading={save.isPending}
							type="submit"
							disabled={saveDisabled}
						>
							Save dates
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}
