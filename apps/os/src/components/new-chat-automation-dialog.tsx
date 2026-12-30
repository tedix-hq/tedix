import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
	CreateOsChatScheduleInputSchema,
	type NewChatSchedule,
} from "@tedix/api-contract/schemas/os-workspace-schedules";
import {
	atLocalClock,
	calendarRepeatPhrase,
	localClock,
	nextCalendarRun,
} from "@tedix/api-contract/utils/chat-schedule-time";
import { useState } from "react";
import {
	ChatScheduleRepeatFields,
	chatRepeatDraft,
	chatRepeatTimeZone,
	chatRepeatTiming,
} from "@/components/chat-schedule-repeat-fields";
import { Button } from "@/components/kumo/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	DialogTrigger,
} from "@/components/kumo/dialog";
import { Input } from "@/components/kumo/input";
import { KumoSelect } from "@/components/kumo/select";
import { Text } from "@/components/kumo/text";
import { Textarea } from "@/components/kumo/textarea";
import { toast } from "@/components/kumo/toast";
import { osApi } from "@/lib/api";
import { isLocalSession } from "@/lib/local-inference";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery } from "@/lib/os-query-options";
import { formatScheduleTimestamp, formatWallClockTime } from "@/lib/time";

const initialRepeat = { repeatMinutes: 1_440, nextRunAt: null };

/** Once a week, on the weekday it is today. */
function weeklyDraft(timeZone: string) {
	const today = localClock(Date.now(), timeZone).slice(0, 10);
	return {
		...chatRepeatDraft(initialRepeat),
		mode: "weekly" as const,
		days: [new Date(today).getUTCDay()],
	};
}

export function NewChatAutomationDialog({
	workspaceId,
	conversationId,
	repeatTask,
}: {
	workspaceId: string;
	conversationId: string;
	/** What a finished task asked for, to have it done again on set days. */
	repeatTask?: string;
}) {
	const [open, setOpen] = useState(false);
	const queryClient = useQueryClient();
	const create = useMutation({
		mutationFn: (input: Omit<NewChatSchedule, "conversationId">) =>
			osApi.osWorkspaces.schedules.createChat({
				workspaceId,
				conversationId,
				...input,
			}),
		onSuccess: () => {
			setOpen(false);
			toast.success(repeatTask ? "The task repeats now" : "Automation saved", {
				description: "Change or pause it in Skills > Schedules.",
			});
			void queryClient.invalidateQueries({
				queryKey: osQuery.osWorkspaces.schedules.key(),
			});
		},
	});

	return (
		<Dialog
			open={open}
			onOpenChange={(next) => {
				if (create.isPending) return;
				if (next) create.reset();
				setOpen(next);
			}}
		>
			<DialogTrigger render={<Button size="sm" variant="secondary" />}>
				{repeatTask ? "Repeat this task" : "New automation"}
			</DialogTrigger>
			<DialogContent size="sm" showCloseButton={!create.isPending}>
				<NewAutomationForm
					repeatTask={repeatTask}
					saving={create.isPending}
					saveError={
						create.isError
							? errorMessage(create.error, "Could not save this automation.")
							: null
					}
					onSave={create.mutate}
					onCancel={() => setOpen(false)}
				/>
			</DialogContent>
		</Dialog>
	);
}

function NewAutomationForm({
	repeatTask,
	saving,
	saveError,
	onSave,
	onCancel,
}: {
	repeatTask?: string;
	saving: boolean;
	saveError: string | null;
	onSave: (input: Omit<NewChatSchedule, "conversationId">) => void;
	onCancel: () => void;
}) {
	const [requestId] = useState(() => crypto.randomUUID());
	const [kind, setKind] = useState<NewChatSchedule["kind"]>(
		repeatTask ? "task" : "reminder",
	);
	const [frequency, setFrequency] = useState<"once" | "repeat">(
		repeatTask ? "repeat" : "once",
	);
	const [error, setError] = useState<string | null>(null);
	const timeZone = chatRepeatTimeZone(initialRepeat);
	const [repeat, setRepeat] = useState(() =>
		repeatTask ? weeklyDraft(timeZone) : chatRepeatDraft(initialRepeat),
	);
	const timing = frequency === "repeat" ? chatRepeatTiming(repeat) : null;
	const calendar =
		timing && "calendarRepeat" in timing && timing.calendarRepeat;
	const needsDate = frequency === "once" || repeat.mode === "interval";

	return (
		<form
			className="contents"
			onSubmit={(event) => {
				event.preventDefault();
				if (saving) return;
				const fields = new FormData(event.currentTarget);
				const text = String(fields.get("text") ?? "").trim();
				const at = String(fields.get("at") ?? "");
				if (!text)
					return setError(
						kind === "reminder"
							? "Enter a reminder message."
							: "Enter task instructions.",
					);
				if (
					needsDate &&
					(!CreateOsChatScheduleInputSchema.shape.at.safeParse(at).success ||
						!(atLocalClock(at, timeZone) > Date.now()))
				)
					return setError("Choose a date and time in the future.");
				const timing = frequency === "repeat" ? chatRepeatTiming(repeat) : {};
				if (!timing) return setError("Choose a valid repeat schedule.");
				setError(null);
				onSave({
					requestId,
					kind,
					text,
					timeZone,
					...(needsDate ? { at } : {}),
					...timing,
				});
			}}
		>
			<DialogHeader>
				<DialogTitle>
					{repeatTask ? "Repeat this task" : "New automation"}
				</DialogTitle>
				<DialogDescription>
					{repeatTask
						? "The workspace agent does it again on the days you choose, with your access, and answers in this task’s chat."
						: "A reminder posts a message here. A task asks this chat’s agent to do something at the scheduled time."}
				</DialogDescription>
			</DialogHeader>
			{repeatTask ? null : (
				<KumoSelect<NewChatSchedule["kind"]>
					label="Type"
					value={kind}
					items={{ reminder: "Reminder", task: "Task" }}
					onValueChange={(value) => value && setKind(value)}
					disabled={saving}
				/>
			)}
			<Textarea
				label={kind === "reminder" ? "Reminder message" : "Task instructions"}
				name="text"
				defaultValue={repeatTask?.slice(0, 2_000)}
				maxLength={2_000}
				required
				disabled={saving}
			/>
			{repeatTask ? null : (
				<KumoSelect<"once" | "repeat">
					label="Frequency"
					value={frequency}
					items={{ once: "Once", repeat: "Repeating" }}
					onValueChange={(value) => value && setFrequency(value)}
					disabled={saving}
				/>
			)}
			{frequency === "repeat" && (
				<ChatScheduleRepeatFields
					value={repeat}
					timeZone={timeZone}
					onChange={setRepeat}
					showIntervalTime={false}
					disabled={saving}
				/>
			)}
			{needsDate && (
				<div className="grid gap-1">
					<Input
						label={frequency === "repeat" ? "First run" : "Date and time"}
						name="at"
						type="datetime-local"
						required
						disabled={saving}
					/>
					<Text role="caption" tone="secondary">
						Time zone: {timeZone}
					</Text>
				</div>
			)}
			{calendar ? (
				<Text role="label" tone="secondary" aria-live="polite">
					{calendarRepeatPhrase(calendar, formatWallClockTime)}. Next run:{" "}
					{formatScheduleTimestamp(
						new Date(
							nextCalendarRun(calendar, timeZone, Date.now()),
						).toISOString(),
						timeZone,
					)}{" "}
					({timeZone}).
				</Text>
			) : null}
			{kind === "task" && !isLocalSession() ? (
				<Text role="label" tone="secondary">
					Each run can use Tedix credits.
				</Text>
			) : null}
			{frequency === "repeat" ? (
				<Text role="label" tone="secondary">
					You can pause it at any time in Skills &gt; Schedules.
				</Text>
			) : null}
			{error || saveError ? (
				<div role="alert">
					<Text role="label" tone="error">
						{error ?? saveError}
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
				<Button type="submit" disabled={saving}>
					{saving ? "Saving…" : "Save"}
				</Button>
			</DialogFooter>
		</form>
	);
}
