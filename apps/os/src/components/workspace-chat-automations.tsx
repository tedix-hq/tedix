import { PencilSimple, Play, Trash } from "@phosphor-icons/react";
import { isLocalSession } from "@/lib/local-inference";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type {
	OsChatSchedule,
	OsChatScheduleChange,
} from "@tedix/api-contract/schemas/os-workspace-schedules";
import {
	calendarRepeatPhrase,
	repeatPhrase,
} from "@tedix/api-contract/utils/chat-schedule-time";
import { useEffect, useId, useState } from "react";
import { ChatDetailsSection } from "@/components/chat-details";
import {
	ChatScheduleDetails,
	ChatScheduleReplacementGuide,
} from "@/components/chat-schedule-details";
import {
	ChatScheduleOnlyChanges,
	ChatScheduleRepeatFields,
	chatRepeatDraft,
	chatRepeatEdit,
	chatRepeatTimeZone,
} from "@/components/chat-schedule-repeat-fields";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Button } from "@/components/kumo/button";
import { Switch } from "@/components/kumo/switch";
import { Text } from "@/components/kumo/text";
import { Textarea } from "@/components/kumo/textarea";
import { toast } from "@/components/kumo/toast";
import { NewChatAutomationDialog } from "@/components/new-chat-automation-dialog";
import { osApi } from "@/lib/api";
import { useOsFormattingPreferences } from "@/lib/format";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery } from "@/lib/os-query-options";
import { formatClockTime, formatWallClockTime } from "@/lib/time";
import type { ChatTurn } from "@/lib/workspace-chat-state";
import { nextRunLine } from "@/lib/workspace-schedules";
import { WorkspaceChatAutomationRuns } from "./workspace-chat-automation-runs";

type Change = OsChatScheduleChange | { action: "remove" };

/** The person's reminders and repeating tasks in this chat. */
export function WorkspaceChatAutomations({
	workspaceId,
	conversationId,
	turns,
}: {
	workspaceId: string;
	conversationId: string;
	turns: readonly ChatTurn[];
}) {
	const queryClient = useQueryClient();
	const list = useQuery({
		...osQuery.osWorkspaces.schedules.listChat.queryOptions({
			input: { workspaceId, conversationId },
		}),
		// The next run moves on without a message in this chat.
		refetchInterval: 60_000,
	});
	const { refetch } = list;
	// A tedi can set or change a schedule in any step of its reply.
	const steps = turns.reduce((sum, turn) => sum + turn.steps.length + 1, 0);
	// An automation can finish without adding a step, especially on failure.
	const runStates = turns
		.filter((turn) => turn.turnId.startsWith("chat-schedule:"))
		.map((turn) => `${turn.turnId}:${turn.status}`)
		.join("|");
	useEffect(() => {
		void refetch();
	}, [steps, runStates, refetch]);
	const change = useMutation({
		mutationFn: async ({ id, change }: { id: string; change: Change }) => {
			const done =
				change.action === "remove"
					? (await osApi.osWorkspaces.schedules.cancelChat({ workspaceId, id }))
							.removed
					: (
							await osApi.osWorkspaces.schedules.updateChat({
								workspaceId,
								id,
								change,
							})
						).updated;
			if (!done)
				throw new Error(
					change.action === "try_once"
						? "This automation is no longer paused or has been removed."
						: "This automation is no longer active.",
				);
		},
		onSuccess: (_, { change }) => {
			if (change.action === "try_once")
				toast.success("Trial sent to this chat. The schedule is still paused.");
		},
		onError: (error) =>
			toast.error(errorMessage(error, "Could not change this automation.")),
		onSettled: () =>
			queryClient.invalidateQueries({
				queryKey: osQuery.osWorkspaces.schedules.key(),
			}),
	});
	return (
		<ChatDetailsSection
			title="Automations"
			action={
				<NewChatAutomationDialog
					workspaceId={workspaceId}
					conversationId={conversationId}
				/>
			}
			empty={
				list.isError
					? errorMessage(list.error, "Could not load automations.")
					: list.isPending
						? "Loading…"
						: undefined
			}
		>
			{list.data?.items.length ? (
				<ul className="m-0 grid list-none gap-2 p-0">
					{list.data.items.map((item) => (
						<Automation
							key={item.id}
							item={item}
							workspaceId={workspaceId}
							conversationId={conversationId}
							busy={change.isPending}
							onChange={(next) =>
								change.mutateAsync({ id: item.id, change: next }).then(
									() => true,
									// The toast says why.
									() => false,
								)
							}
						/>
					))}
					<li>
						<Text role="caption" tone="secondary">
							An automation answers with this chat’s model if that runs on your
							organization’s own key or gateway. Otherwise it uses the
							organization’s default model
							{isLocalSession() ? "." : ", which can use Tedix credits."}
						</Text>
					</li>
				</ul>
			) : null}
		</ChatDetailsSection>
	);
}

function Automation({
	item,
	workspaceId,
	conversationId,
	busy,
	onChange,
}: {
	item: OsChatSchedule;
	workspaceId: string;
	conversationId: string;
	busy: boolean;
	onChange: (change: Change) => Promise<boolean>;
}) {
	useOsFormattingPreferences();
	const [editing, setEditing] = useState(false);
	const [removing, setRemoving] = useState(false);
	const trialNoticeId = useId();
	if (editing)
		return (
			<li>
				<AutomationEditor
					item={item}
					busy={busy}
					onCancel={() => setEditing(false)}
					onSave={async (change) => {
						if (await onChange(change)) setEditing(false);
					}}
				/>
			</li>
		);
	const failed =
		(item.pastRuns?.[0]?.status ?? item.lastResult?.status) === "failed";
	const timeZone = chatRepeatTimeZone(item);
	return (
		<li className="grid min-w-0 gap-0.5">
			<div className="flex min-w-0 items-center gap-2">
				<Text role="control" truncate className="min-w-0 flex-1">
					{item.text}
				</Text>
				<Switch
					size="sm"
					aria-label={`Automation on: ${item.text}`}
					checked={!item.paused}
					disabled={busy}
					onCheckedChange={(on) =>
						void onChange({ action: on ? "resume" : "pause" })
					}
				/>
			</div>
			<div className="flex min-w-0 items-center gap-1">
				<Text
					role="caption"
					tone={failed ? "error" : "secondary"}
					className="min-w-0 flex-1"
				>
					{[
						item.calendarRepeat
							? `${calendarRepeatPhrase(item.calendarRepeat, formatWallClockTime)} (${timeZone})`
							: (repeatPhrase(
									item.repeatMinutes,
									item.nextRunAt === null ? null : Date.parse(item.nextRunAt),
									timeZone,
									formatClockTime,
								) ?? "Once"),
						item.paused
							? "Paused"
							: nextRunLine(item.nextRunAt, new Date(), { timeZone }),
						item.notifyOnlyOnChange ? "Notifies on changes" : null,
						failed ? "Last run failed" : null,
					]
						.filter(Boolean)
						.join(" · ")}
				</Text>
				{!item.paused && (
					<Button
						aria-label={`Run now: ${item.text}`}
						title="Run now"
						disabled={busy}
						icon={<Play aria-hidden />}
						onClick={() => void onChange({ action: "run_now" })}
						size="icon-sm"
						variant="ghost"
					/>
				)}
				<Button
					aria-label={`Edit: ${item.text}`}
					title="Edit"
					disabled={busy}
					icon={<PencilSimple aria-hidden />}
					onClick={() => setEditing(true)}
					size="icon-sm"
					variant="ghost"
				/>
				<Button
					aria-label={`Remove: ${item.text}`}
					title="Remove"
					disabled={busy}
					icon={<Trash aria-hidden />}
					onClick={() => setRemoving(true)}
					size="icon-sm"
					variant="ghost"
				/>
			</div>
			<ChatScheduleDetails details={item.chatDetails} />
			{item.paused && (
				<div className="grid gap-1">
					<Text role="caption" tone="secondary">
						No automatic runs while paused. A run already in progress can still
						finish. Use the switch to turn on automatic runs.
					</Text>
					<Text id={trialNoticeId} role="caption" tone="secondary">
						{item.kind === "reminder"
							? "Try once posts the saved reminder in this chat."
							: "Try once runs the saved task and posts the answer in this chat."}{" "}
						The schedule stays paused and its timing stays the same.
					</Text>
					<Button
						className="justify-self-start"
						aria-label={`Try once: ${item.text}`}
						aria-describedby={trialNoticeId}
						disabled={busy}
						icon={<Play aria-hidden />}
						onClick={() =>
							void onChange({
								action: "try_once",
								requestId: crypto.randomUUID(),
							})
						}
						size="sm"
						variant="secondary"
					>
						Try once
					</Button>
				</div>
			)}
			<WorkspaceChatAutomationRuns
				item={item}
				workspaceId={workspaceId}
				conversationId={conversationId}
				busy={busy}
				onRetry={(failedTurnId) =>
					void onChange({ action: "run_now", failedTurnId })
				}
			/>
			<ConfirmDialog
				open={removing}
				onOpenChange={setRemoving}
				title="Remove this automation?"
				description={`“${item.text}” will not run again.`}
				confirmLabel="Remove"
				pendingLabel="Removing…"
				destructive
				isPending={busy}
				onConfirm={() =>
					void onChange({ action: "remove" }).then(() => setRemoving(false))
				}
			/>
		</li>
	);
}

function AutomationEditor({
	item,
	busy,
	onCancel,
	onSave,
}: {
	item: OsChatSchedule;
	busy: boolean;
	onCancel: () => void;
	onSave: (change: OsChatScheduleChange) => Promise<void>;
}) {
	const [text, setText] = useState(item.text);
	const [repeat, setRepeat] = useState(() => chatRepeatDraft(item));
	const timing = chatRepeatEdit(item, repeat);
	const [onlyChanges, setOnlyChanges] = useState(
		item.notifyOnlyOnChange ?? false,
	);
	const valid =
		text.trim() !== "" && text.trim().length <= 2_000 && timing !== null;
	return (
		<form
			className="grid gap-2"
			onSubmit={(event) => {
				event.preventDefault();
				if (!valid || busy) return;
				void onSave({
					action: "edit",
					text: text.trim(),
					...timing,
					...(onlyChanges === (item.notifyOnlyOnChange ?? false)
						? {}
						: { notifyOnlyOnChange: onlyChanges }),
				});
			}}
		>
			<ChatScheduleDetails details={item.chatDetails} />
			<ChatScheduleReplacementGuide />
			<Textarea
				aria-label="What to do"
				autoFocus
				rows={3}
				value={text}
				onChange={(event) => setText(event.target.value)}
			/>
			{(item.repeatMinutes !== null || item.calendarRepeat) && (
				<ChatScheduleRepeatFields
					value={repeat}
					timeZone={chatRepeatTimeZone(item)}
					onChange={setRepeat}
				/>
			)}
			{item.kind === "task" &&
				(item.repeatMinutes !== null || item.calendarRepeat) && (
					<ChatScheduleOnlyChanges
						checked={onlyChanges}
						onChange={setOnlyChanges}
						disabled={busy}
					/>
				)}
			<div className="flex justify-end gap-1">
				<Button type="button" size="sm" variant="ghost" onClick={onCancel}>
					Cancel
				</Button>
				<Button type="submit" size="sm" disabled={!valid || busy}>
					Save
				</Button>
			</div>
		</form>
	);
}
