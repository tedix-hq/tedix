import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { OsScheduleRow } from "@tedix/api-contract/schemas/os-workspace-schedules";
import type { WorkItem } from "@tedix/api-contract/schemas/work-item-record";
import {
	dayIn,
	moveDay,
	nextRepeatDay,
	repeatHandoff,
	repeatHandoffDateProblem,
	repeatText,
	TaskRepeatSchema,
	taskRepeat,
	type TaskRepeat,
} from "@tedix/api-contract/utils/task-repeat";
import { useState } from "react";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Checkbox } from "@/components/kumo/checkbox";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogTitle,
} from "@/components/kumo/dialog";
import { Input } from "@/components/kumo/input";
import { Label } from "@/components/kumo/label";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";
import { Textarea } from "@/components/kumo/textarea";
import { toast } from "@/components/kumo/toast";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery } from "@/lib/os-query-options";
import { chosenRepeat, NO_REPEAT, nextCopyText } from "@/lib/task-repeat-words";
import { workDate } from "@/lib/work-detail";
import { TaskRepeatField } from "./task-repeat-field";

export function RepeatHandoffDialog({
	row,
	onClose,
}: {
	row: OsScheduleRow | null;
	onClose: () => void;
}) {
	const queryClient = useQueryClient();
	const save = useMutation({
		mutationFn: (input: Parameters<typeof osApi.workItems.handOffRepeat>[0]) =>
			osApi.workItems.handOffRepeat(input),
		onSuccess: () => {
			onClose();
			toast.success("Handoff confirmed", {
				description:
					"Finish the last old task to open the first one in the new period.",
			});
			return Promise.all([
				queryClient.invalidateQueries({ queryKey: osQuery.workItems.key() }),
				queryClient.invalidateQueries({
					queryKey: osQuery.osWorkspaces.schedules.key(),
				}),
			]);
		},
	});
	const detail = useQuery({
		...osQuery.workItems.getById.queryOptions({
			input: { id: row?.id ?? "", view: "item" },
		}),
		enabled: !!row,
	});
	const item = detail.data?.workItem;
	const oldRule = taskRepeat(item?.metadata);
	const oldDue = item?.dueDate?.slice(0, 10);
	const saved = repeatHandoff(item?.metadata);
	return (
		<Dialog
			open={!!row}
			onOpenChange={(open) => {
				if (!open && !save.isPending) {
					onClose();
					save.reset();
				}
			}}
		>
			<DialogContent showCloseButton={!save.isPending}>
				<DialogTitle>Carry a task into a new period</DialogTitle>
				<DialogDescription className="break-words">
					{row?.name}
				</DialogDescription>
				{saved ? (
					<Text>
						Handoff confirmed. After the last old task is finished, the first
						new task is due {workDate(saved.firstDue)} ({saved.repeats.timeZone}
						).
					</Text>
				) : detail.isError ? (
					<LoadError
						title="Could not load the task"
						error={detail.error}
						onRetry={() => void detail.refetch()}
					/>
				) : item &&
				  oldRule &&
				  oldDue &&
				  item.executorType === "human" &&
				  item.disposition === "accepted" &&
				  !item.handedInAt ? (
					<HandoffForm
						key={`${item.id}:${item.version}`}
						item={item}
						oldRule={oldRule}
						oldDue={oldDue}
						save={save}
						onClose={onClose}
					/>
				) : (
					<Text>
						{detail.isPending
							? "Loading task…"
							: "This task is no longer available for handoff."}
					</Text>
				)}
			</DialogContent>
		</Dialog>
	);
}

function HandoffForm({
	item,
	oldRule,
	oldDue,
	save,
	onClose,
}: {
	item: WorkItem;
	oldRule: TaskRepeat;
	oldDue: string;
	save: ReturnType<
		typeof useMutation<
			WorkItem,
			Error,
			Parameters<typeof osApi.workItems.handOffRepeat>[0]
		>
	>;
	onClose: () => void;
}) {
	const [periodStart, setPeriodStart] = useState(() => moveDay(oldDue, 1));
	const [firstDue, setFirstDue] = useState(() => {
		const next = nextRepeatDay(oldRule, oldDue);
		const today = dayIn(oldRule.timeZone, new Date());
		return next < today ? today : next;
	});
	const [choice, setChoice] = useState({
		...NO_REPEAT,
		mode: "weekly" as const,
	} as typeof NO_REPEAT);
	const [zone, setZone] = useState(oldRule.timeZone);
	const [description, setDescription] = useState(item.description ?? "");
	const [doneLooksLike, setDoneLooksLike] = useState(
		item.acceptanceContract?.doneLooksLike ?? "",
	);
	const [confirmed, setConfirmed] = useState(false);
	const sources = useQuery(
		osQuery.workItems.listWorkItemSources.queryOptions({
			input: { workItemId: item.id, limit: 100 },
		}),
	);
	const chosen = chosenRepeat(choice, firstDue);
	const rule =
		chosen && TaskRepeatSchema.safeParse({ ...chosen, timeZone: zone }).data;
	const problem =
		rule && firstDue && periodStart
			? repeatHandoffDateProblem(
					oldRule,
					oldDue,
					{ firstDue, periodStart, repeats: rule },
					new Date(),
				)
			: undefined;
	const valid =
		rule &&
		firstDue &&
		periodStart &&
		!problem &&
		doneLooksLike.trim() &&
		confirmed &&
		sources.isSuccess;
	return (
		<form
			className="grid min-w-0 gap-4"
			onChange={(event) => {
				if (
					event.target instanceof HTMLTextAreaElement ||
					(event.target instanceof HTMLInputElement &&
						event.target.type !== "checkbox")
				)
					setConfirmed(false);
			}}
			onSubmit={(event) => {
				event.preventDefault();
				if (!valid || !rule || save.isPending) return;
				const draft = {
					id: item.id,
					expectedWorkItemVersion: item.version,
					periodStart,
					firstDue,
					repeats: rule,
					description,
					doneLooksLike,
					confirmedTargets: true as const,
				};
				const previous = save.variables;
				const requestId =
					previous &&
					Object.entries(draft).every(
						([key, value]) =>
							JSON.stringify(value) ===
							JSON.stringify(previous[key as keyof typeof draft]),
					)
						? previous.requestId
						: crypto.randomUUID();
				save.mutate({ ...draft, requestId });
			}}
		>
			<div className="grid gap-1">
				<Text weight="semibold">Old period</Text>
				<Text>
					Open task: {workDate(oldDue)} · {repeatText(oldRule)} ·{" "}
					{oldRule.timeZone}
				</Text>
				<Text>
					Without a handoff: {nextCopyText(oldRule, oldDue)} The old repeat
					stops after the open task is finished. Its history stays on the old
					tasks.
				</Text>
			</div>
			<div className="grid gap-2 sm:grid-cols-2">
				<Input
					label="New period starts"
					type="date"
					required
					value={periodStart}
					onChange={(event) => setPeriodStart(event.target.value)}
				/>
				<Input
					label="First new due date"
					type="date"
					required
					value={firstDue}
					onChange={(event) => setFirstDue(event.target.value)}
				/>
			</div>
			<TaskRepeatField
				choice={choice}
				dueDate={firstDue}
				always
				onChange={(next) => {
					setChoice(next);
					setConfirmed(false);
				}}
			/>
			<Input
				label="New time zone"
				required
				value={zone}
				onChange={(event) => setZone(event.target.value)}
			/>
			{rule && firstDue ? (
				<Text className="break-words">
					{repeatText(rule)} · {rule.timeZone}. The first task keeps{" "}
					{workDate(firstDue)} as its due date even if the old task finishes
					late.
				</Text>
			) : null}
			{problem ? <Text tone="error">{problem}</Text> : null}
			<div className="grid min-w-0 gap-2">
				<Text weight="semibold">Review sources and outputs</Text>
				<Text>
					Attached sources stay on the{" "}
					<Link href={`/work/items/${item.id}`}>old task</Link>. Put the links
					for the new period in the instructions and done-when below.
				</Text>
				{sources.isError ? (
					<LoadError
						title="Could not check old sources"
						error={sources.error}
						onRetry={() => void sources.refetch()}
					/>
				) : sources.isPending ? (
					<Text>Checking old sources…</Text>
				) : (
					<ul className="list-disc space-y-1 pl-5 [overflow-wrap:anywhere]">
						{sources.data.data.map((source) => (
							<li key={source.id}>
								{source.title ?? source.externalUrl ?? source.externalId}
							</li>
						))}
					</ul>
				)}
				<Label htmlFor="handoff-instructions">
					New instructions and source links
				</Label>
				<Textarea
					id="handoff-instructions"
					maxLength={10_000}
					value={description}
					onChange={(event) => setDescription(event.target.value)}
				/>
				<Label htmlFor="handoff-done">
					New done-when and output destinations
				</Label>
				<Textarea
					id="handoff-done"
					maxLength={2_000}
					required
					value={doneLooksLike}
					onChange={(event) => setDoneLooksLike(event.target.value)}
				/>
				<Checkbox
					label="I checked the dates, sources and output destinations for the new period."
					checked={confirmed}
					onCheckedChange={setConfirmed}
				/>
			</div>
			{save.isError ? (
				<div role="alert">
					<Text tone="error">
						{errorMessage(
							save.error,
							"Could not confirm the handoff. Try again.",
						)}
					</Text>
				</div>
			) : null}
			<DialogFooter>
				<Button
					type="button"
					variant="secondary"
					disabled={save.isPending}
					onClick={() => {
						save.reset();
						onClose();
					}}
				>
					Cancel
				</Button>
				<Button type="submit" disabled={!valid || save.isPending}>
					{save.isPending ? "Confirming…" : "Confirm handoff"}
				</Button>
			</DialogFooter>
		</form>
	);
}
