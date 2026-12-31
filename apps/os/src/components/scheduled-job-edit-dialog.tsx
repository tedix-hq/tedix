import {
	UpdateOsChatScheduleInputSchema,
	UpdateOsTediScheduleInputSchema,
} from "@tedix/api-contract/schemas/os-workspace-schedules";
import { useState } from "react";
import {
	ChatScheduleDetails,
	ChatScheduleReplacementGuide,
} from "@/components/chat-schedule-details";
import {
	ChatScheduleRepeatFields,
	chatRepeatDraft,
	chatRepeatEdit,
	chatRepeatTimeZone,
} from "@/components/chat-schedule-repeat-fields";
import { Alert, AlertDescription } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { Input } from "@/components/kumo/input";
import { Textarea } from "@/components/kumo/textarea";
import type {
	ScheduledJob,
	ScheduledJobChange,
} from "@/lib/scheduled-job-actions";

function readChanges(
	row: ScheduledJob,
	form: FormData,
	repeat: ReturnType<typeof chatRepeatDraft> | null,
): ScheduledJobChange | null {
	const text = (field: string) => String(form.get(field) ?? "").trim();
	const edited = (field: string, original: string) => {
		const value = text(field);
		return value === original.trim() ? undefined : value;
	};
	const repeatMinutes = Number(text("repeatMinutes"));
	const repeatChanged =
		form.has("repeatMinutes") && repeatMinutes !== row.repeatMinutes;

	if (row.kind === "chat") {
		const next = edited("message", row.name);
		const timing = repeat ? chatRepeatEdit(row, repeat) : {};
		if (!timing) throw new Error("Check the repeat fields.");
		if (next === undefined && Object.keys(timing).length === 0) return null;
		const { change } = UpdateOsChatScheduleInputSchema.parse({
			workspaceId: row.workspaceId,
			id: row.id,
			change: {
				action: "edit",
				...(next !== undefined ? { text: next } : {}),
				...timing,
			},
		});
		return change.action === "edit" ? { row, change } : null;
	}
	const fields = {
		name: edited("name", row.name),
		message: edited("message", row.edit?.message ?? ""),
		expr: row.cron ? edited("expr", row.cron) : undefined,
		tz: row.cron ? edited("tz", row.timeZone ?? "UTC") : undefined,
		everyMs: repeatChanged ? Math.round(repeatMinutes * 60_000) : undefined,
	};
	if (!Object.values(fields).some((value) => value !== undefined)) return null;
	const {
		id: _,
		tediId: __,
		...patch
	} = UpdateOsTediScheduleInputSchema.parse({
		tediId: row.tediId,
		id: row.id,
		...fields,
	});
	return { row, patch };
}

export function ScheduledJobEditDialog({
	row,
	changing,
	error,
	onClose,
	onSave,
}: {
	row: ScheduledJob;
	changing: boolean;
	error: string | null;
	onClose: () => void;
	onSave: (change: ScheduledJobChange) => void;
}) {
	const [invalid, setInvalid] = useState(false);
	const [repeat, setRepeat] = useState(() =>
		row.kind === "chat" && (row.calendarRepeat || row.repeatMinutes !== null)
			? chatRepeatDraft(row)
			: null,
	);
	return (
		<Dialog open onOpenChange={(open) => !open && !changing && onClose()}>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>Edit schedule</DialogTitle>
					<DialogDescription>{row.name}</DialogDescription>
				</DialogHeader>
				<form
					className="grid gap-3"
					onSubmit={(event) => {
						event.preventDefault();
						if (changing) return;
						let change: ScheduledJobChange | null;
						try {
							change = readChanges(
								row,
								new FormData(event.currentTarget),
								repeat,
							);
						} catch {
							setInvalid(true);
							return;
						}
						setInvalid(false);
						if (change) onSave(change);
						else onClose();
					}}
				>
					{row.kind === "chat" && (
						<>
							<ChatScheduleDetails details={row.chatDetails} />
							<ChatScheduleReplacementGuide />
						</>
					)}
					{row.kind === "tedi" ? (
						<label className="grid gap-1">
							Name
							<Input
								name="name"
								required
								maxLength={100}
								defaultValue={row.name}
							/>
						</label>
					) : null}
					<label className="grid gap-1">
						{row.kind === "chat" ? "Reminder or task text" : "Instructions"}
						<Textarea
							name="message"
							required
							maxLength={row.kind === "chat" ? 2000 : 4000}
							defaultValue={row.kind === "chat" ? row.name : row.edit?.message}
						/>
					</label>
					{row.kind === "chat" ? (
						repeat && (
							<ChatScheduleRepeatFields
								value={repeat}
								timeZone={chatRepeatTimeZone(row)}
								onChange={setRepeat}
							/>
						)
					) : row.cron ? (
						<>
							<label className="grid gap-1">
								Cron expression
								<Input
									name="expr"
									required
									maxLength={200}
									defaultValue={row.cron}
								/>
							</label>
							<label className="grid gap-1">
								Time zone
								<Input
									name="tz"
									required
									maxLength={100}
									defaultValue={row.timeZone ?? "UTC"}
								/>
							</label>
						</>
					) : row.repeatMinutes != null ? (
						<label className="grid gap-1">
							Repeat every (minutes)
							<Input
								name="repeatMinutes"
								type="number"
								required
								min={1}
								max={43200}
								step="any"
								defaultValue={row.repeatMinutes}
							/>
						</label>
					) : null}
					{invalid || error ? (
						<Alert variant="warning">
							<AlertDescription>
								{invalid ? "Check the schedule fields and try again." : error}
							</AlertDescription>
						</Alert>
					) : null}
					<DialogFooter>
						<Button
							type="button"
							variant="secondary"
							disabled={changing}
							onClick={onClose}
						>
							Cancel
						</Button>
						<Button type="submit" disabled={changing}>
							Save changes
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}
