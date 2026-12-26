import {
	useInfiniteQuery,
	useMutation,
	useQueryClient,
} from "@tanstack/react-query";
import type { OsScheduleRow } from "@tedix/api-contract/schemas/os-workspace-schedules";
import { useState } from "react";
import { Alert, AlertDescription, LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Empty } from "@/components/kumo/empty";
import { Link } from "@/components/kumo/link";
import { SegmentedControl } from "@/components/kumo/segmented-control";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery, osQueryKeys } from "@/lib/os-query-options";
import { DeleteScheduleDialog } from "./delete-schedule-dialog";
import { NewTriggerDialog } from "./new-trigger-dialog";
import {
	scheduleKinds,
	scheduleStatus,
	scheduleStatuses,
	SchedulesTable,
} from "./schedules-table";

type KindFilter = "all" | keyof typeof scheduleKinds;
type StatusFilter = "all" | keyof typeof scheduleStatuses;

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
						Reminders and automatic runs you can access.
					</Text>
				</div>
				<div className="flex flex-wrap gap-2">
					<Button
						variant="secondary"
						render={<Link href="/skills" variant="plain" />}
					>
						Choose a skill to schedule
					</Button>
					<Button variant="secondary" onClick={() => setCreating(true)}>
						Add event trigger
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
							...(
								Object.keys(scheduleKinds) as (keyof typeof scheduleKinds)[]
							).map((kind) => ({ value: kind, label: scheduleKinds[kind] })),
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
			{changeError !== null && !confirm ? (
				<Alert variant="warning">
					<AlertDescription>{changeError}</AlertDescription>
				</Alert>
			) : null}
			{items.length ? (
				<SchedulesTable
					items={items}
					changing={change.isPending}
					onToggle={(row) => change.mutate({ row })}
					onRequestDelete={(row) => {
						change.reset();
						setConfirm(row);
					}}
				/>
			) : list.isSuccess && !list.hasNextPage ? (
				<Empty
					appearance="quiet"
					title={
						filtered ? "No schedules match these filters" : "No schedules yet"
					}
					description={
						filtered
							? "Clear the filters to see every schedule."
							: "To run a skill every morning, open it and add a schedule under Settings."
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
							<Button render={<Link href="/skills" variant="plain" />}>
								Open Skills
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
			<DeleteScheduleDialog
				schedule={confirm}
				changing={change.isPending}
				error={changeError}
				onClose={() => {
					setConfirm(null);
					change.reset();
				}}
				onDelete={(row) => change.mutate({ row, remove: true })}
			/>
		</section>
	);
}
