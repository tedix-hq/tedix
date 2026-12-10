import {
	useInfiniteQuery,
	useMutation,
	useQueryClient,
} from "@tanstack/react-query";
import type { OsScheduleRow } from "@tedix/api-contract/schemas/os-workspace-schedules";
import { useState } from "react";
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
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/kumo/table";
import { SegmentedControl } from "@/components/kumo/segmented-control";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import { osApi } from "@/lib/api";
import { osQuery, osQueryKeys } from "@/lib/os-query-options";
import { scheduleCadence } from "@/lib/schedule-cadence";
import { formatDateTime } from "@/lib/time";

const kinds = {
	tedi: "Tedi",
	skill: "Skill",
	app: "App",
	chat: "Workspace chat",
};

type KindFilter = "all" | keyof typeof kinds;
type StatusFilter = "all" | "scheduled" | "paused";

function rowKey(row: OsScheduleRow) {
	if (row.kind === "app") return `${row.kind}:${row.gadgetId}:${row.id}`;
	if (row.kind === "tedi") return `${row.kind}:${row.tediId}:${row.id}`;
	if (row.kind === "chat") return `${row.kind}:${row.workspaceId}:${row.id}`;
	return `${row.kind}:${row.id}`;
}

export function SchedulesApp() {
	const queryClient = useQueryClient();
	const [kindFilter, setKindFilter] = useState<KindFilter>("all");
	const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
	const [confirm, setConfirm] = useState<OsScheduleRow | null>(null);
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
			(statusFilter === "all" ||
				row.enabled === (statusFilter === "scheduled")),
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
				<Button
					variant="secondary"
					disabled={list.isFetching || change.isPending}
					onClick={() => void list.refetch()}
				>
					Reload
				</Button>
			</div>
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
							{ value: "scheduled", label: "Scheduled" },
							{ value: "paused", label: "Paused" },
						]}
					/>
				</div>
			) : null}
			{list.isPending ? <ListSkeleton /> : null}
			{list.isError ? (
				<Alert variant="warning">
					<AlertDescription>
						Could not read schedules. Reload to try again.
					</AlertDescription>
				</Alert>
			) : null}
			{[...warnings].map((warning) => (
				<Alert key={warning} variant="warning">
					<AlertDescription>{warning}</AlertDescription>
				</Alert>
			))}
			{change.isError && !confirm ? (
				<Alert variant="warning">
					<AlertDescription>{change.error.message}</AlertDescription>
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
												{row.source}
											</Text>
										) : null}
									</TableCell>
									<TableCell>{kinds[row.kind]}</TableCell>
									<TableCell>{scheduleCadence(row.cron)}</TableCell>
									<TableCell>
										{row.nextRunAt
											? formatDateTime(new Date(row.nextRunAt), {
													dateStyle: "medium",
													timeStyle: "short",
												})
											: "—"}
									</TableCell>
									<TableCell>{row.enabled ? "Scheduled" : "Paused"}</TableCell>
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
							<AlertDescription>{change.error.message}</AlertDescription>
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
