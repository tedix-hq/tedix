import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
	CreateOsChatScheduleInputSchema,
	type NewChatSchedule,
	type OsChatScheduleCost,
} from "@tedix/api-contract/schemas/os-workspace-schedules";
import {
	atLocalClock,
	calendarRepeatPhrase,
	nextCalendarRun,
} from "@tedix/api-contract/utils/chat-schedule-time";
import { useState } from "react";
import { ChatScheduleAudience } from "@/components/chat-schedule-details";
import {
	ChatScheduleOnlyChanges,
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
import { formatNumber, useOsFormattingPreferences } from "@/lib/format";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery } from "@/lib/os-query-options";
import { formatScheduleTimestamp, formatWallClockTime } from "@/lib/time";

const initialRepeat = { repeatMinutes: 1_440, nextRunAt: null };

export function NewChatAutomationDialog({
	workspaceId,
	conversationId,
}: {
	workspaceId: string;
	conversationId: string;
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
			toast.success("Automation saved paused", {
				description: "Use Try once here in Chat details before turning it on.",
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
				New automation
			</DialogTrigger>
			<DialogContent size="sm" showCloseButton={!create.isPending}>
				<NewAutomationForm
					open={open}
					workspaceId={workspaceId}
					conversationId={conversationId}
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
	open,
	workspaceId,
	conversationId,
	saving,
	saveError,
	onSave,
	onCancel,
}: {
	open: boolean;
	workspaceId: string;
	conversationId: string;
	saving: boolean;
	saveError: string | null;
	onSave: (input: Omit<NewChatSchedule, "conversationId">) => void;
	onCancel: () => void;
}) {
	const [requestId] = useState(() => crypto.randomUUID());
	const [kind, setKind] = useState<NewChatSchedule["kind"]>("reminder");
	const [frequency, setFrequency] = useState<"once" | "repeat">("once");
	const [error, setError] = useState<string | null>(null);
	const [onlyChanges, setOnlyChanges] = useState(false);
	const timeZone = chatRepeatTimeZone(initialRepeat);
	const [repeat, setRepeat] = useState(() => chatRepeatDraft(initialRepeat));
	const timing = frequency === "repeat" ? chatRepeatTiming(repeat) : null;
	const calendar =
		timing && "calendarRepeat" in timing && timing.calendarRepeat;
	const needsDate = frequency === "once" || repeat.mode === "interval";
	const cost = useQuery({
		...osQuery.osWorkspaces.schedules.previewChatCost.queryOptions({
			input: { workspaceId, conversationId },
		}),
		enabled: open && kind === "task",
		staleTime: 0,
		retry: false,
	});
	const checkingCost =
		kind === "task" && (cost.isFetching || (cost.isPending && !cost.isPaused));

	return (
		<form
			className="contents"
			onSubmit={(event) => {
				event.preventDefault();
				if (saving || checkingCost) return;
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
					paused: true,
					...(kind === "task" && frequency === "repeat" && onlyChanges
						? { notifyOnlyOnChange: true }
						: {}),
					...(needsDate ? { at } : {}),
					...timing,
				});
			}}
		>
			<DialogHeader>
				<DialogTitle>New automation</DialogTitle>
				<DialogDescription>
					A reminder posts a message here. A task asks this chat’s agent to do
					something at the scheduled time. It won’t run automatically until you
					turn it on.
				</DialogDescription>
			</DialogHeader>
			<ChatScheduleAudience />
			<KumoSelect<NewChatSchedule["kind"]>
				label="Type"
				value={kind}
				items={{ reminder: "Reminder", task: "Task" }}
				onValueChange={(value) => value && setKind(value)}
				disabled={saving}
			/>
			<Textarea
				label={kind === "reminder" ? "Reminder message" : "Task instructions"}
				name="text"
				maxLength={2_000}
				required
				disabled={saving}
			/>
			<KumoSelect<"once" | "repeat">
				label="Frequency"
				value={frequency}
				items={{ once: "Once", repeat: "Repeating" }}
				onValueChange={(value) => value && setFrequency(value)}
				disabled={saving}
			/>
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
					{calendarRepeatPhrase(calendar, formatWallClockTime)}. First run if
					turned on now:{" "}
					{formatScheduleTimestamp(
						new Date(
							nextCalendarRun(calendar, timeZone, Date.now()),
						).toISOString(),
						timeZone,
					)}{" "}
					({timeZone}).
				</Text>
			) : null}
			{kind === "task" && frequency === "repeat" ? (
				<ChatScheduleOnlyChanges
					checked={onlyChanges}
					onChange={setOnlyChanges}
					disabled={saving}
				/>
			) : null}
			{kind === "task" ? (
				<ChatTaskCost
					checking={checkingCost}
					cost={cost.isSuccess ? cost.data : undefined}
					repeating={frequency === "repeat"}
				/>
			) : (
				<Text role="caption" tone="secondary">
					Reminders post a message without using a model or credits.
				</Text>
			)}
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
				<Button type="submit" disabled={saving || checkingCost}>
					{saving ? "Saving…" : "Save paused"}
				</Button>
			</DialogFooter>
		</form>
	);
}

const costCopy: Record<OsChatScheduleCost["route"], [string, string]> = {
	tedix_credits: [
		"Uses your organization’s Tedix credits",
		"Estimate unavailable: you don’t have access to billing figures.",
	],
	organization_provider: [
		"Starts on your organization’s provider account (key or gateway)",
		"Estimate unavailable: your provider sets the price and bills your organization.",
	],
	credits_disabled: [
		"No payment route is available for this task",
		"Estimate unavailable: scheduled tasks can’t use your personal runner.",
	],
	local_model: [
		"Uses a model on this computer",
		"No Tedix credits or external model charges.",
	],
	local_workers_ai: [
		"Uses the Cloudflare account configured for this local setup",
		"Estimate unavailable: Cloudflare sets the price and bills that account.",
	],
	own_model_unavailable: [
		"Your organization’s configured provider model is unavailable",
		"Estimate unavailable: the task won’t switch to Tedix credits automatically.",
	],
	private_memory: [
		"This chat uses private memory",
		"Estimate unavailable: scheduled tasks can’t run in this chat.",
	],
	model_unavailable: [
		"No model is available for this task",
		"Estimate unavailable until a model is configured.",
	],
	unknown: [
		"Payment route unavailable",
		"Estimate unavailable: Tedix couldn’t confirm which account would be used.",
	],
};

function ChatTaskCost({
	checking,
	cost,
	repeating,
}: {
	checking: boolean;
	cost?: OsChatScheduleCost;
	repeating: boolean;
}) {
	useOsFormattingPreferences();
	const [payer, estimate] = costCopy[cost?.route ?? "unknown"];
	const credits = cost?.creditsPerRun;
	return (
		<div className="grid min-w-0 gap-1 rounded-lg border border-kumo-hairline p-3">
			<Text role="label">Cost before turning it on</Text>
			<div className="grid gap-1" aria-live="polite">
				{checking ? (
					<Text role="caption" tone="secondary">
						Checking how this task is billed…
					</Text>
				) : (
					<>
						<Text role="control">{payer}</Text>
						<Text role="caption" tone="secondary">
							{credits === undefined
								? estimate
								: `Planning estimate: about ${formatNumber(credits)} Tedix credits per run. Actual usage varies; a run may be blocked by credit limits.`}
						</Text>
					</>
				)}
			</div>
			<Text role="caption" tone="secondary">
				After saving, use Try once to run the task once and see the answer in
				this chat. The schedule stays paused.{" "}
				{repeating
					? "When you turn it on, each scheduled run can incur costs."
					: "When you turn it on, it runs once at the scheduled time."}{" "}
				This preview applies to one run; routing can change before it runs.
			</Text>
		</div>
	);
}
