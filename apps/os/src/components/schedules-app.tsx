import {
	useInfiniteQuery,
	useMutation,
	useQueryClient,
} from "@tanstack/react-query";
import type { OsScheduleRow } from "@tedix/api-contract/schemas/os-workspace-schedules";
import { useState } from "react";
import { Alert, AlertDescription, LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { ListNoMatches, ListEmpty } from "@/components/list-state";
import { Link } from "@/components/kumo/link";
import { SearchInput } from "@/components/kumo/search-input";
import { FilterButtons } from "./status-filters";
import { useLoadRemainingPages } from "@/hooks/use-load-remaining-pages";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import { osApi } from "@/lib/api";
import { osTimeZone } from "@/lib/format";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery, osQueryKeys } from "@/lib/os-query-options";
import {
	changeScheduledJob,
	type ScheduledJob,
	type ScheduledJobChange,
} from "@/lib/scheduled-job-actions";
import { useCanManageConnections } from "@/lib/connections-permissions";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { DeleteScheduleDialog } from "./delete-schedule-dialog";
import { NewTriggerDialog } from "./new-trigger-dialog";
import { ScheduledJobEditDialog } from "./scheduled-job-edit-dialog";
import { StopRepeatingDialog } from "./stop-repeating-dialog";
import { RepeatHandoffDialog } from "./repeat-handoff-dialog";
import { AddSkillScheduleDialog } from "./skill-schedule-add-dialog";
import {
	scheduleKinds,
	scheduleStatus,
	scheduleStatuses,
	SchedulesTable,
} from "./schedules-table";

type KindFilter = "all" | keyof typeof scheduleKinds;
type StatusFilter = "all" | keyof typeof scheduleStatuses;

type ResultFilter = "all" | "problem" | "awaiting_approval";

export function SchedulesApp() {
	const queryClient = useQueryClient();
	const canAddTrigger = useCanManageConnections();
	const role = useOsOperationalContext().data?.authority.role;
	const canSchedule = role === "owner" || role === "admin";
	const [addingSkill, setAddingSkill] = useState(false);
	const [skillForm, resetSkillForm] = useState(0);
	const openSkillForm = () => {
		resetSkillForm((current) => current + 1);
		setAddingSkill(true);
	};
	const [kindFilter, setKindFilter] = useState<KindFilter>("all");
	const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
	const [search, setSearch] = useState("");
	const [resultFilter, setResultFilter] = useState<ResultFilter>("all");
	const [confirm, setConfirm] = useState<OsScheduleRow | null>(null);
	const [handoff, setHandoff] = useState<OsScheduleRow | null>(null);
	const [editing, setEditing] = useState<ScheduledJob | null>(null);
	const [followRunUntil, setFollowRunUntil] = useState(0);
	const [creating, setCreating] = useState(false);
	const list = useInfiniteQuery(
		osQuery.osWorkspaces.schedules.listAll.infiniteOptions({
			input: (page: number) => ({ page }),
			initialPageParam: 0,
			getNextPageParam: (page) => page.nextPage ?? undefined,
			refetchInterval: (query) => {
				if (Date.now() < followRunUntil) return 2000;
				const skillRunning = query.state.data?.pages.some((page) =>
					page.items.some(
						(row) =>
							row.kind === "skill" &&
							(row.lastResult?.status === "queued" ||
								row.lastResult?.status === "running"),
					),
				);
				return skillRunning ? 10_000 : false;
			},
		}),
	);
	const change = useMutation({
		mutationFn: async (
			request:
				| { row: OsScheduleRow; remove?: boolean }
				| { job: ScheduledJobChange },
		) => {
			if ("job" in request) return changeScheduledJob(request.job);
			const { row, remove } = request;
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
				case "task":
					await osApi.workItems.updateSpecification({
						id: row.id,
						planning: remove
							? { repeats: null }
							: { repeatsPaused: row.enabled ? true : null },
					});
					break;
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
		onSuccess: (_, request) => {
			if ("job" in request) {
				if (!("action" in request.job)) setEditing(null);
				else if (request.job.action === "run_now")
					setFollowRunUntil(Date.now() + 12_000);
			} else if (request.remove) setConfirm(null);
		},
		onSettled: () =>
			Promise.all([
				queryClient.invalidateQueries({
					queryKey: osQuery.osWorkspaces.schedules.key(),
				}),
				queryClient.invalidateQueries({
					queryKey: osQueryKeys.skillSchedules(),
				}),
				queryClient.invalidateQueries({ queryKey: osQuery.workItems.key() }),
				queryClient.invalidateQueries({
					queryKey: osQuery.osAppRuntime.listTriggers.key(),
				}),
				queryClient.invalidateQueries({
					queryKey: osQuery.tedis.listSchedules.key(),
				}),
			]),
	});
	const loaded = list.data?.pages.flatMap((page) => page.items) ?? [];
	const term = search.trim().toLowerCase();
	const filtered =
		kindFilter !== "all" ||
		statusFilter !== "all" ||
		resultFilter !== "all" ||
		!!term;
	useLoadRemainingPages({ ...list, hasNextPage: filtered && list.hasNextPage });
	const items = loaded.filter((row) => {
		if (kindFilter !== "all" && row.kind !== kindFilter) return false;
		if (statusFilter !== "all" && scheduleStatus(row) !== statusFilter)
			return false;
		const result = row.lastResult?.status;
		if (
			resultFilter === "problem" &&
			result !== "failed" &&
			result !== "denied" &&
			result !== "budget_blocked"
		)
			return false;
		if (resultFilter === "awaiting_approval" && result !== resultFilter)
			return false;
		return (
			!term ||
			[
				row.name,
				row.source,
				row.usage?.runsFor,
				row.pausedTediName,
				row.lastResult?.reason,
			].some((field) => field?.toLowerCase().includes(term))
		);
	});
	const warnings = new Set(list.data?.pages.flatMap((page) => page.warnings));
	const changeError = change.isError
		? errorMessage(change.error, "Could not save that change. Try again.")
		: null;

	return (
		<section className="grid grid-cols-1 gap-4" aria-label="Schedules">
			<div className="flex flex-wrap items-start justify-between gap-3">
				<div>
					<Text as="h2" role="section" weight="semibold">
						Schedules
					</Text>
					<Text as="p" tone="secondary">
						Reminders, automatic runs and repeating tasks you can access.
					</Text>
				</div>
				<div className="flex flex-wrap gap-2">
					{canSchedule ? (
						<Button variant="secondary" onClick={openSkillForm}>
							Schedule a skill
						</Button>
					) : null}
					{canAddTrigger && (
						<Button variant="secondary" onClick={() => setCreating(true)}>
							Add event trigger
						</Button>
					)}
					<Button
						variant="secondary"
						disabled={list.isFetching || change.isPending}
						onClick={() => void list.refetch()}
					>
						Reload
					</Button>
				</div>
			</div>
			<AddSkillScheduleDialog
				key={skillForm}
				open={addingSkill && canSchedule}
				close={() => setAddingSkill(false)}
			/>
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
				<div className="grid grid-cols-1 gap-2">
					<SearchInput
						aria-label="Search schedules"
						placeholder="Search schedules by name, source or person"
						containerClassName="w-full sm:max-w-md"
						value={search}
						onChange={(event) => setSearch(event.target.value)}
					/>
					<FilterButtons<KindFilter>
						label="Schedule type"
						value={kindFilter}
						onChange={setKindFilter}
						options={[
							{ value: "all", label: "All types" },
							...(
								Object.keys(scheduleKinds) as (keyof typeof scheduleKinds)[]
							).map((kind) => ({ value: kind, label: scheduleKinds[kind] })),
						]}
					/>
					<FilterButtons<StatusFilter>
						label="Schedule status"
						value={statusFilter}
						onChange={setStatusFilter}
						options={[
							{ value: "all", label: "Any status" },
							{ value: "scheduled", label: scheduleStatuses.scheduled },
							{ value: "paused", label: scheduleStatuses.paused },
							{ value: "finished", label: scheduleStatuses.finished },
						]}
					/>
					<FilterButtons<ResultFilter>
						label="Last run result"
						value={resultFilter}
						onChange={setResultFilter}
						options={[
							{ value: "all", label: "Any result" },
							{ value: "problem", label: "Failed or blocked" },
							{ value: "awaiting_approval", label: "Awaiting approval" },
						]}
					/>
					{filtered && list.hasNextPage && (
						<Text aria-live="polite" tone="secondary">
							{list.isError
								? "Only loaded schedules are shown."
								: "Searching more schedules…"}
						</Text>
					)}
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
			{changeError !== null && !confirm && !editing ? (
				<Alert variant="warning">
					<AlertDescription>{changeError}</AlertDescription>
				</Alert>
			) : null}
			{items.length ? (
				<SchedulesTable
					items={items}
					changing={change.isPending}
					onToggle={(row) => change.mutate({ row })}
					onHandOff={setHandoff}
					onChangeJob={(job) => change.mutate({ job })}
					onEditJob={(row) => {
						change.reset();
						setEditing(row);
					}}
					onRequestDelete={(row) => {
						change.reset();
						// Ending a person's repeat keeps the open task, so nothing to confirm.
						if (row.kind === "task" && !row.tediId)
							return change.mutate({ row, remove: true });
						setConfirm(row);
					}}
				/>
			) : list.isSuccess && !list.hasNextPage ? (
				filtered ? (
					<ListNoMatches
						title="No schedules match these filters"
						description="Try another search or clear the filters."
						onClear={() => {
							setSearch("");
							setResultFilter("all");
							setKindFilter("all");
							setStatusFilter("all");
						}}
					/>
				) : (
					<ListEmpty
						title="No schedules yet"
						description={
							canSchedule
								? "Choose a skill and when it should run."
								: "An owner or admin can schedule skills to run automatically."
						}
						action={
							canSchedule ? (
								<Button onClick={openSkillForm}>Schedule a skill</Button>
							) : (
								<Button render={<Link href="/skills" variant="plain" />}>
									Open Skills
								</Button>
							)
						}
					/>
				)
			) : null}
			{list.hasNextPage && (!filtered || list.isError) ? (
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
			<StopRepeatingDialog
				title={confirm?.kind === "task" ? confirm.name : null}
				isPending={change.isPending}
				error={change.error}
				onClose={() => {
					setConfirm(null);
					change.reset();
				}}
				onConfirm={() =>
					confirm && change.mutate({ row: confirm, remove: true })
				}
			/>
			<RepeatHandoffDialog row={handoff} onClose={() => setHandoff(null)} />
			<DeleteScheduleDialog
				schedule={confirm?.kind === "task" ? null : confirm}
				changing={change.isPending}
				error={changeError}
				onClose={() => {
					setConfirm(null);
					change.reset();
				}}
				onDelete={(row) => change.mutate({ row, remove: true })}
			/>
			{editing ? (
				<ScheduledJobEditDialog
					row={editing}
					changing={change.isPending}
					error={changeError}
					onClose={() => {
						setEditing(null);
						change.reset();
					}}
					onSave={(job) => change.mutate({ job })}
				/>
			) : null}
		</section>
	);
}
