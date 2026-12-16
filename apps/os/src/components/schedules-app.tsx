import {
	type UseQueryResult,
	useInfiniteQuery,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import type { OsScheduleRow } from "@tedix/api-contract/schemas/os-workspace-schedules";
import { useState } from "react";
import { Alert, AlertDescription, LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Empty } from "@/components/kumo/empty";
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
import { KumoSelect } from "@/components/kumo/select";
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
			<NewTriggerDialog
				open={creating}
				onClose={() => setCreating(false)}
				onCreated={() =>
					queryClient.invalidateQueries({
						queryKey: osQuery.osWorkspaces.schedules.key(),
					})
				}
			/>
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
					<AlertDescription>
						{errorMessage(
							change.error,
							"Could not save that change. Try again.",
						)}
					</AlertDescription>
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
				<Empty
					appearance="quiet"
					title={
						filtered ? "No schedules match these filters" : "No schedules yet"
					}
					description={
						filtered
							? "Clear the filters to see every schedule."
							: "Create a trigger to run something on a schedule."
					}
					contents={
						filtered ? (
							<Button
								variant="secondary"
								onClick={() => {
									setKindFilter("all");
									setStatusFilter("all");
								}}
							>
								Clear filters
							</Button>
						) : (
							<Button variant="default" onClick={() => setCreating(true)}>
								New trigger
							</Button>
						)
					}
				/>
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
							<AlertDescription>
								{errorMessage(
									change.error,
									"Could not save that change. Try again.",
								)}
							</AlertDescription>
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

function TriggerChoice({
	label,
	query,
	items,
	value,
	onChange,
	empty,
	disabled = false,
}: {
	label: string;
	query: Pick<
		UseQueryResult<unknown, unknown>,
		"isPending" | "isFetching" | "isError" | "error" | "refetch"
	>;
	items: { value: string; label: string }[];
	value: string | null;
	onChange: (value: string) => void;
	empty: string;
	disabled?: boolean;
}) {
	if (!disabled && query.isError) {
		return (
			<LoadError
				title={`Could not load ${label.toLowerCase()} choices`}
				error={query.error}
				onRetry={() => query.refetch()}
				retrying={query.isFetching}
			/>
		);
	}
	return (
		<KumoSelect<string>
			label={label}
			items={items}
			value={value}
			placeholder={`Choose ${label === "Account" ? "an" : "a"} ${label.toLowerCase()}`}
			loading={!disabled && query.isPending}
			disabled={disabled || items.length === 0}
			description={
				!disabled && !query.isPending && !items.length ? empty : undefined
			}
			onValueChange={(next) => onChange(next ?? "")}
		/>
	);
}

function NewTriggerDialog({
	open,
	onClose,
	onCreated,
}: {
	open: boolean;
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
		osQuery.tedis.list.queryOptions({ input: { limit: 100 }, enabled: open }),
	);
	const tedi = tedis.data?.data.find((row) => row.id === tediId);
	const skills = useQuery({
		...osQuery.skills.listByOrg.queryOptions({
			input: { tediId, limit: 100, summary: true, excludeDrafts: true },
		}),
		enabled: open && !!tedi,
	});
	const accounts = useQuery(
		osQuery.connections.getConnectionsOverview.queryOptions({
			input: { scope: "organization" },
			enabled: open,
		}),
	);
	const choices = (accounts.data?.rows ?? []).filter(
		(row) =>
			row.connectionInstanceId &&
			(spec.providerIds as readonly string[]).includes(row.provider.appId),
	);
	const workflows = skills.data?.entries ?? [];
	const account = choices.find((row) => row.connectionInstanceId === accountId);
	const skill = workflows.find((entry) => entry.id === skillKey);
	const create = useMutation({
		mutationFn: async () => {
			if (!tedi || !account?.connectionInstanceId || !skill)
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
		!create.isPending &&
		tedis.isSuccess &&
		accounts.isSuccess &&
		skills.isSuccess &&
		tedi &&
		account &&
		skill &&
		(spec.field === null || target.trim() !== "");
	return (
		<Dialog
			open={open}
			onOpenChange={(next) => {
				if (!next && !create.isPending) onClose();
			}}
			onOpenChangeComplete={(next) => {
				if (next) return;
				setTediId("");
				setEvent("pull_request_opened");
				setAccountId("");
				setSkillKey("");
				setTarget("");
				create.reset();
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
					<TriggerChoice
						label="Tedi"
						query={tedis}
						value={tedi?.id ?? null}
						items={(tedis.data?.data ?? []).map((row) => ({
							value: row.id,
							label: row.displayName ?? row.name,
						}))}
						empty="Add a tedi in Team before creating a trigger."
						onChange={(value) => {
							setTediId(value);
							setSkillKey("");
						}}
					/>
					<KumoSelect<EventKind>
						label="Event"
						value={event}
						items={(Object.keys(events) as EventKind[]).map((value) => ({
							value,
							label: events[value].label,
						}))}
						onValueChange={(value) => {
							if (!value) return;
							setEvent(value);
							setAccountId("");
							setTarget("");
						}}
					/>
					<TriggerChoice
						label="Account"
						query={accounts}
						value={account?.connectionInstanceId ?? null}
						items={choices.map((row) => ({
							value: row.connectionInstanceId!,
							label: `${row.provider.name} · ${row.instanceLabel ?? row.accountLabel ?? "Account"}`,
						}))}
						empty="Connect an organization account for this event in Accounts."
						onChange={setAccountId}
					/>
					{spec.field && (
						<Input
							label={spec.field}
							value={target}
							placeholder={spec.placeholder}
							onChange={(change) => setTarget(change.target.value)}
						/>
					)}
					<TriggerChoice
						label="Workflow"
						query={skills}
						value={tedi ? (skill?.id ?? null) : null}
						items={workflows.map(({ id, title }) => ({
							value: id,
							label: title,
						}))}
						disabled={!tedi}
						empty="Choose another tedi or publish a workflow for this one."
						onChange={setSkillKey}
					/>
					{create.isError ? (
						<Alert variant="warning">
							<AlertDescription>
								{errorMessage(
									create.error,
									"Could not create the schedule. Try again.",
								)}
							</AlertDescription>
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
							disabled={!ready}
							loading={create.isPending}
						>
							Create trigger
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}
