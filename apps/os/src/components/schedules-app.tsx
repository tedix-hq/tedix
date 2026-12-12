import {
	useInfiniteQuery,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import type { OsScheduleRow } from "@tedix/api-contract/schemas/os-workspace-schedules";
import { useState } from "react";
import { Alert, AlertDescription, LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/kumo/table";
import { SegmentedControl } from "@/components/kumo/segmented-control";
import { Input } from "@/components/kumo/input";
import { Label } from "@/components/kumo/label";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery, osQueryKeys } from "@/lib/os-query-options";
import { scheduleCadence } from "@/lib/schedule-cadence";
import { formatDateTime } from "@/lib/time";

const kinds = {
	tedi: "Tedi",
	skill: "Skill",
	app: "App",
	chat: "Workspace chat",
	event: "Event trigger",
};

const events = {
	pull_request_opened: {
		label: "New pull request",
		providerIds: ["github", "github-pat-key"],
		field: "Repository (owner/name)",
		placeholder: "acme/website",
	},
	new_email: {
		label: "New email in Gmail Inbox",
		providerIds: ["google-gmail"],
		field: null,
		placeholder: "",
	},
	new_channel_message: {
		label: "New Slack channel message",
		providerIds: ["slack"],
		field: "Slack channel ID",
		placeholder: "C0123456789",
	},
} as const;
type EventKind = keyof typeof events;

type KindFilter = "all" | keyof typeof kinds;
const scheduleStatuses = {
	scheduled: "Scheduled",
	paused: "Paused",
	finished: "Finished",
} as const;
type StatusFilter = "all" | keyof typeof scheduleStatuses;

function scheduleStatus(row: OsScheduleRow): keyof typeof scheduleStatuses {
	if (row.enabled) return "scheduled";
	return row.kind === "event" && row.checkInWakeAt ? "finished" : "paused";
}

function rowKey(row: OsScheduleRow) {
	if (row.kind === "app") return `${row.kind}:${row.gadgetId}:${row.id}`;
	if (row.kind === "tedi") return `${row.kind}:${row.tediId}:${row.id}`;
	if (row.kind === "chat") return `${row.kind}:${row.workspaceId}:${row.id}`;
	if (row.kind === "event") return `${row.kind}:${row.tediId}:${row.id}`;
	return `${row.kind}:${row.id}`;
}

export function SchedulesApp() {
	const queryClient = useQueryClient();
	const [kindFilter, setKindFilter] = useState<KindFilter>("all");
	const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
	const [confirm, setConfirm] = useState<OsScheduleRow | null>(null);
	const [creating, setCreating] = useState(false);
	const list = useInfiniteQuery(
		osQuery.osWorkspaces.schedules.listAll.infiniteOptions({
			input: (page: number) => ({ page }),
			initialPageParam: 0,
			getNextPageParam: (page) => page.nextPage ?? undefined,
		}),
	);
	const change = useMutation({
		mutationFn: async ({
			row,
			remove,
		}: {
			row: OsScheduleRow;
			remove?: boolean;
		}) => {
			if (row.kind === "skill" && remove) {
				await osApi.skills.removeSchedule({ id: row.id });
				return;
			}
			switch (row.kind) {
				case "tedi": {
					const result = await osApi.osWorkspaces.schedules.cancelTedi({
						tediId: row.tediId,
						id: row.id,
					});
					if (!result.removed)
						throw new Error("This schedule is no longer active.");
					break;
				}
				case "chat": {
					const result = await osApi.osWorkspaces.schedules.cancelChat({
						workspaceId: row.workspaceId,
						id: row.id,
					});
					if (!result.removed)
						throw new Error("This schedule is no longer active.");
					break;
				}
				case "skill":
					await osApi.skills.updateSchedule({
						id: row.id,
						enabled: !row.enabled,
					});
					break;
				case "event":
					throw new Error("Event triggers cannot be changed here yet.");
				case "app":
					await osApi.osAppRuntime.setTriggerEnabled({
						workspaceId: row.workspaceId,
						gadgetId: row.gadgetId,
						triggerId: row.id,
						enabled: !row.enabled,
					});
					break;
			}
		},
		onSuccess: (_, { remove }) => {
			if (remove) setConfirm(null);
		},
		onSettled: () =>
			Promise.all([
				queryClient.invalidateQueries({
					queryKey: osQuery.osWorkspaces.schedules.key(),
				}),
				queryClient.invalidateQueries({
					queryKey: osQueryKeys.skillSchedules(),
				}),
				queryClient.invalidateQueries({
					queryKey: osQuery.osAppRuntime.listTriggers.key(),
				}),
				queryClient.invalidateQueries({
					queryKey: osQuery.tedis.listSchedules.key(),
				}),
			]),
	});
	const loaded = list.data?.pages.flatMap((page) => page.items) ?? [];
	const items = loaded.filter(
		(row) =>
			(kindFilter === "all" || row.kind === kindFilter) &&
			(statusFilter === "all" || scheduleStatus(row) === statusFilter),
	);
	const filtered = kindFilter !== "all" || statusFilter !== "all";
	const warnings = new Set(list.data?.pages.flatMap((page) => page.warnings));

	return (
		<section className="grid gap-4" aria-label="Schedules">
			<div className="flex flex-wrap items-start justify-between gap-3">
				<div>
					<Text as="h2" role="section" weight="semibold">
						Schedules
					</Text>
					<Text as="p" tone="secondary">
						Reminders and automatic runs you can access.
					</Text>
				</div>
				<div className="flex gap-2">
					<Button variant="default" onClick={() => setCreating(true)}>
						New trigger
					</Button>
					<Button
						variant="secondary"
						disabled={list.isFetching || change.isPending}
						onClick={() => void list.refetch()}
					>
						Reload
					</Button>
				</div>
			</div>
			{creating ? (
				<NewTriggerDialog
					onClose={() => setCreating(false)}
					onCreated={() =>
						queryClient.invalidateQueries({
							queryKey: osQuery.osWorkspaces.schedules.key(),
						})
					}
				/>
			) : null}
			{loaded.length || list.isPending ? (
				<div className="flex flex-wrap gap-3">
					<SegmentedControl
						ariaLabel="Schedule type"
						value={kindFilter}
						onValueChange={setKindFilter}
						options={[
							{ value: "all", label: "All types" },
							...(Object.keys(kinds) as (keyof typeof kinds)[]).map((kind) => ({
								value: kind,
								label: kinds[kind],
							})),
						]}
					/>
					<SegmentedControl
						ariaLabel="Schedule status"
						value={statusFilter}
						onValueChange={setStatusFilter}
						options={[
							{ value: "all", label: "Any status" },
							{ value: "scheduled", label: scheduleStatuses.scheduled },
							{ value: "paused", label: scheduleStatuses.paused },
							{ value: "finished", label: scheduleStatuses.finished },
						]}
					/>
				</div>
			) : null}
			{list.isPending ? <ListSkeleton /> : null}
			{list.isError ? (
				<LoadError
					title="Could not read schedules"
					error={list.error}
					onRetry={() => void list.refetch()}
					retrying={list.isFetching}
				/>
			) : null}
			{[...warnings].map((warning) => (
				<Alert key={warning} variant="warning">
					<AlertDescription>{warning}</AlertDescription>
				</Alert>
			))}
			{change.isError && !confirm ? (
				<Alert variant="warning">
					<AlertDescription>{errorMessage(change.error, "Could not save that change. Try again.")}</AlertDescription>
				</Alert>
			) : null}
			{items.length ? (
				<div className="overflow-x-auto">
					<Table>
						<TableHeader>
							<TableRow>
								<TableHead>Schedule</TableHead>
								<TableHead>Type</TableHead>
								<TableHead>Cadence</TableHead>
								<TableHead>Next run</TableHead>
								<TableHead>Status</TableHead>
								<TableHead>Actions</TableHead>
							</TableRow>
						</TableHeader>
						<TableBody>
							{items.map((row) => (
								<TableRow key={rowKey(row)}>
									<TableCell>
										<Text
											as="p"
											className="max-w-prose break-words"
											weight="medium"
										>
											{row.name}
										</Text>
										{row.kind !== "skill" ? (
											<Text as="p" tone="secondary">
												{row.kind === "event"
													? `${row.source} · ${row.filter}`
													: row.source}
											</Text>
										) : null}
										{row.kind === "event" && row.checkInWakeAt ? (
											<Text as="p" tone="secondary">
												History · Check-in wake ·{" "}
												{formatDateTime(new Date(row.checkInWakeAt), {
													dateStyle: "medium",
													timeStyle: "short",
												})}
											</Text>
										) : null}
									</TableCell>
									<TableCell>{kinds[row.kind]}</TableCell>
									<TableCell>
										{row.kind === "event"
											? "When it happens"
											: scheduleCadence(row.cron)}
									</TableCell>
									<TableCell>
										{row.nextRunAt
											? formatDateTime(new Date(row.nextRunAt), {
													dateStyle: "medium",
													timeStyle: "short",
												})
											: "—"}
									</TableCell>
									<TableCell>{scheduleStatuses[scheduleStatus(row)]}</TableCell>
									<TableCell>
										{row.canManage ? (
											<div className="flex flex-wrap gap-2">
												{row.kind === "tedi" || row.kind === "chat" ? null : (
													<Button
														variant="secondary"
														disabled={change.isPending}
														onClick={() => change.mutate({ row })}
													>
														{row.enabled ? "Pause" : "Resume"}
													</Button>
												)}
												{row.kind === "app" ? null : (
													<Button
														variant="secondary"
														disabled={change.isPending}
														onClick={() => {
															change.reset();
															setConfirm(row);
														}}
													>
														Delete
													</Button>
												)}
											</div>
										) : (
											"—"
										)}
									</TableCell>
								</TableRow>
							))}
						</TableBody>
					</Table>
				</div>
			) : list.isSuccess && !list.hasNextPage ? (
				<Text as="p">No schedules to show.</Text>
			) : null}
			{list.hasNextPage ? (
				<div>
					<Button
						variant="secondary"
						disabled={list.isFetching || change.isPending}
						onClick={() => void list.fetchNextPage()}
					>
						{list.isFetchingNextPage ? "Loading…" : "Load more"}
					</Button>
				</div>
			) : null}
			<Dialog
				open={confirm !== null}
				onOpenChange={(open) => {
					if (!open && !change.isPending) {
						setConfirm(null);
						change.reset();
					}
				}}
			>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>Delete this schedule?</DialogTitle>
						<DialogDescription>
							{confirm?.name} will no longer run.
						</DialogDescription>
					</DialogHeader>
					{change.isError ? (
						<Alert variant="warning">
							<AlertDescription>{errorMessage(change.error, "Could not save that change. Try again.")}</AlertDescription>
						</Alert>
					) : null}
					<DialogFooter>
						<Button
							variant="secondary"
							disabled={change.isPending}
							onClick={() => {
								setConfirm(null);
								change.reset();
							}}
						>
							Keep schedule
						</Button>
						<Button
							variant="destructive"
							disabled={change.isPending}
							onClick={() => {
								if (confirm) change.mutate({ row: confirm, remove: true });
							}}
						>
							Delete schedule
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
		</section>
	);
}

function NewTriggerDialog({
	onClose,
	onCreated,
}: {
	onClose: () => void;
	onCreated: () => Promise<unknown>;
}) {
	const [tediId, setTediId] = useState("");
	const [event, setEvent] = useState<EventKind>("pull_request_opened");
	const [accountId, setAccountId] = useState("");
	const [skillKey, setSkillKey] = useState("");
	const [target, setTarget] = useState("");
	const spec = events[event];
	const tedis = useQuery(
		osQuery.tedis.list.queryOptions({ input: { limit: 100 } }),
	);
	const skills = useQuery({
		...osQuery.skills.listByOrg.queryOptions({
			input: { tediId, limit: 100, summary: true, excludeDrafts: true },
		}),
		enabled: Boolean(tediId),
	});
	const accounts = useQuery(
		osQuery.connections.getConnectionsOverview.queryOptions({
			input: { scope: "organization" },
		}),
	);
	const choices = (accounts.data?.rows ?? []).filter(
		(row) =>
			row.connectionInstanceId &&
			(spec.providerIds as readonly string[]).includes(row.provider.appId),
	);
	const workflows = skills.data?.entries ?? [];
	const create = useMutation({
		mutationFn: async () => {
			const account = choices.find(
				(row) => row.connectionInstanceId === accountId,
			);
			const skill = workflows.find((entry) => entry.id === skillKey);
			if (!account?.connectionInstanceId || !skill)
				throw new Error("Choose a tedi, an account and a workflow.");
			const base = {
				tediId,
				skillId: skill.id,
				skillRevision: skill.revision,
				connectionInstanceId: account.connectionInstanceId,
			};
			if (event === "pull_request_opened")
				return osApi.tedis.createEventTrigger({
					...base,
					event,
					providerId:
						account.provider.appId === "github-pat-key"
							? "github-pat-key"
							: "github",
					repository: target.trim(),
				});
			if (event === "new_channel_message")
				return osApi.tedis.createEventTrigger({
					...base,
					event,
					channelId: target.trim(),
				});
			return osApi.tedis.createEventTrigger({ ...base, event });
		},
		onSuccess: async () => {
			await onCreated();
			onClose();
		},
	});
	const ready =
		tediId &&
		accountId &&
		skillKey &&
		(spec.field === null || target.trim() !== "");
	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open && !create.isPending) onClose();
			}}
		>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>New trigger</DialogTitle>
					<DialogDescription>
						Run a tedi workflow when something new arrives.
					</DialogDescription>
				</DialogHeader>
				<form
					className="grid gap-3"
					onSubmit={(submit) => {
						submit.preventDefault();
						if (ready) create.mutate();
					}}
				>
					<Label>
						Tedi
						<select
							className="w-full rounded border p-2"
							value={tediId}
							onChange={(change) => {
								setTediId(change.target.value);
								setSkillKey("");
							}}
						>
							<option value="">Choose a tedi</option>
							{(tedis.data?.data ?? []).map((tedi) => (
								<option key={tedi.id} value={tedi.id}>
									{tedi.displayName ?? tedi.name}
								</option>
							))}
						</select>
					</Label>
					<Label>
						Event
						<select
							className="w-full rounded border p-2"
							value={event}
							onChange={(change) => {
								setEvent(change.target.value as EventKind);
								setAccountId("");
								setTarget("");
							}}
						>
							{(Object.keys(events) as EventKind[]).map((key) => (
								<option key={key} value={key}>
									{events[key].label}
								</option>
							))}
						</select>
					</Label>
					<Label>
						Account
						<select
							className="w-full rounded border p-2"
							value={accountId}
							onChange={(change) => setAccountId(change.target.value)}
						>
							<option value="">Choose an account</option>
							{choices.map((row) => (
								<option
									key={row.connectionInstanceId}
									value={row.connectionInstanceId}
								>
									{row.provider.name} ·{" "}
									{row.instanceLabel ?? row.accountLabel ?? "Account"}
								</option>
							))}
						</select>
					</Label>
					{spec.field ? (
						<Label>
							{spec.field}
							<Input
								value={target}
								placeholder={spec.placeholder}
								onChange={(change) => setTarget(change.target.value)}
							/>
						</Label>
					) : null}
					<Label>
						Workflow
						<select
							className="w-full rounded border p-2"
							value={skillKey}
							disabled={!tediId}
							onChange={(change) => setSkillKey(change.target.value)}
						>
							<option value="">Choose a workflow</option>
							{workflows.map((entry) => (
								<option key={entry.id} value={entry.id}>
									{entry.title}
								</option>
							))}
						</select>
					</Label>
					{create.isError ? (
						<Alert variant="warning">
							<AlertDescription>{errorMessage(create.error, "Could not create the schedule. Try again.")}</AlertDescription>
						</Alert>
					) : null}
					<DialogFooter>
						<Button
							type="button"
							variant="secondary"
							disabled={create.isPending}
							onClick={onClose}
						>
							Cancel
						</Button>
						<Button
							type="submit"
							variant="default"
							disabled={!ready || create.isPending}
						>
							Create trigger
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}
