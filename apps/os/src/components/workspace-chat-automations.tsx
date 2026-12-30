import { PencilSimple, Play, Trash } from "@phosphor-icons/react";
import { isLocalSession } from "@/lib/local-inference";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type {
	OsChatSchedule,
	OsChatScheduleChange,
} from "@tedix/api-contract/schemas/os-workspace-schedules";
import { repeatPhrase } from "@tedix/api-contract/utils/chat-schedule-time";
import { useEffect, useState } from "react";
import { ChatDetailsSection } from "@/components/chat-details";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Button } from "@/components/kumo/button";
import { Input } from "@/components/kumo/input";
import { KumoSelect } from "@/components/kumo/select";
import { Switch } from "@/components/kumo/switch";
import { Text } from "@/components/kumo/text";
import { Textarea } from "@/components/kumo/textarea";
import { toast } from "@/components/kumo/toast";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery } from "@/lib/os-query-options";
import type { ChatTurn } from "@/lib/workspace-chat-state";
import { nextRunLine } from "@/lib/workspace-schedules";
import { WorkspaceChatAutomationRuns } from "./workspace-chat-automation-runs";

const UNITS = { minute: 1, hour: 60, day: 1_440 } as const;
type Unit = keyof typeof UNITS;

function interval(minutes: number): { every: number; unit: Unit } {
	const unit =
		minutes % UNITS.day === 0
			? "day"
			: minutes % UNITS.hour === 0
				? "hour"
				: "minute";
	return { every: minutes / UNITS[unit], unit };
}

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
	useEffect(() => {
		void refetch();
	}, [steps, refetch]);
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
			if (!done) throw new Error("This automation is no longer active.");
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
			empty={
				list.isError
					? errorMessage(list.error, "Could not load automations.")
					: list.isPending
						? "Loading…"
						: "Ask in this chat for a reminder or a repeating task."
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
	const [editing, setEditing] = useState(false);
	const [removing, setRemoving] = useState(false);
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
	const failed = item.lastResult?.status === "failed";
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
						repeatPhrase(
							item.repeatMinutes,
							item.nextRunAt === null ? null : Date.parse(item.nextRunAt),
							Intl.DateTimeFormat().resolvedOptions().timeZone,
						) ?? "Once",
						item.paused ? "Paused" : nextRunLine(item.nextRunAt),
						failed ? "Last run failed" : null,
					]
						.filter(Boolean)
						.join(" · ")}
				</Text>
				<Button
					aria-label={`Run now: ${item.text}`}
					title={item.paused ? "Turn it on to run it" : "Run now"}
					disabled={busy || item.paused}
					icon={<Play aria-hidden />}
					onClick={() => void onChange({ action: "run_now" })}
					size="icon-sm"
					variant="ghost"
				/>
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
	const start = interval(item.repeatMinutes ?? 60);
	const [text, setText] = useState(item.text);
	const [every, setEvery] = useState(String(start.every));
	const [unit, setUnit] = useState<Unit>(start.unit);
	const repeatMinutes = Number(every) * UNITS[unit];
	const valid =
		text.trim() !== "" &&
		text.trim().length <= 2_000 &&
		(item.repeatMinutes === null ||
			(Number.isInteger(repeatMinutes) &&
				repeatMinutes >= 1 &&
				repeatMinutes <= 525_600));
	return (
		<form
			className="grid gap-2"
			onSubmit={(event) => {
				event.preventDefault();
				if (!valid || busy) return;
				// A new interval restarts the clock, so send it only when it changed.
				void onSave({
					action: "edit",
					text: text.trim(),
					...(item.repeatMinutes !== null &&
					repeatMinutes !== item.repeatMinutes
						? { repeatMinutes }
						: {}),
				});
			}}
		>
			<Textarea
				aria-label="What to do"
				autoFocus
				rows={3}
				value={text}
				onChange={(event) => setText(event.target.value)}
			/>
			{item.repeatMinutes === null ? null : (
				<div className="flex items-center gap-2">
					<Text role="caption" tone="secondary">
						Every
					</Text>
					<Input
						aria-label="Repeat every"
						className="w-16"
						inputMode="numeric"
						size="sm"
						value={every}
						onChange={(event) => setEvery(event.target.value)}
					/>
					<KumoSelect
						aria-label="Unit"
						size="sm"
						value={unit}
						onValueChange={(value) => value && setUnit(value as Unit)}
						items={{ minute: "minutes", hour: "hours", day: "days" }}
					/>
				</div>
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
