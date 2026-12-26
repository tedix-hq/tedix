import { Alarm } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { SkillSchedule } from "@tedix/api-contract/schemas/skill-run-schemas";
import type {
	WorkflowDefinition,
	WorkflowDefinitionHealth,
} from "@tedix/api-contract/contracts/workflows";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { useMemo, useState } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { LoadError } from "@/components/kumo/alert";
import {
	Empty,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
} from "@/components/kumo/empty";
import { Link } from "@/components/kumo/link";
import { ListSkeleton } from "@/components/list-skeleton";
import { SectionEyebrow } from "@/components/section-eyebrow";
import {
	SkillScheduleDialog,
	scheduleUpdateConfirmation,
	useUpdateSkillSchedule,
} from "@/components/skill-schedule-controls";
import { TriggerRow } from "@/components/trigger-row";
import { Pagination } from "@/components/kumo/pagination";
import { osApi } from "@/lib/api";
import { osQueryKeys } from "@/lib/os-query-options";
import {
	skillSchedulesQueryOptions,
	workflowDefinitionHealthQueryOptions,
	workflowDefinitionsQueryOptions,
} from "@/lib/query-options/skills";
import { errorMessage, orpcErrorCode } from "@/lib/orpc-error";
import { osTimeZone } from "@/lib/format";
import { useTediNames } from "@/lib/use-tedi-names";
import { SKILLS_PAGE_SIZE, type SkillsSearch } from "@/lib/skills-search";

const TRIGGER_DEFINITION_LOOKUP_LIMIT = 200;

/** Dynamic-skill definitions keyed by their owning skill id. */
function dynamicDefinitionsBySkillId(
	definitions: readonly WorkflowDefinition[],
): Record<string, WorkflowDefinition> {
	const map: Record<string, WorkflowDefinition> = {};
	for (const definition of definitions) {
		if (definition.kind === "dynamic_skill")
			map[definition.skillId] = definition;
	}
	return map;
}

/** Enabled triggers first, each group by soonest next fire. */
function sortTriggers(schedules: readonly SkillSchedule[]): SkillSchedule[] {
	return [...schedules].sort((a, b) => {
		if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
		return a.nextFireAt.localeCompare(b.nextFireAt);
	});
}

function TriggersEmpty() {
	return (
		<Empty appearance="quiet">
			<EmptyHeader>
				<EmptyMedia variant="icon">
					<Alarm size={20} />
				</EmptyMedia>
				<EmptyTitle>No schedules yet</EmptyTitle>
				<EmptyDescription>
					To run a skill every morning, open it and add a schedule under
					Settings.
				</EmptyDescription>
			</EmptyHeader>
		</Empty>
	);
}

type RunNowInput = {
	skillId: string;
	tediId: string;
	params: Record<string, unknown>;
	idempotencyKey: string;
	confirmDestructive: boolean;
	expectedSkillRevision?: number;
};

export function TriggersPanel({
	search = { section: "triggers", q: "", page: 1, showArchived: false },
	onPageChange = () => undefined,
}: {
	search?: Pick<SkillsSearch, "q" | "page" | "section" | "showArchived">;
	onPageChange?: (page: number) => void;
}) {
	const queryClient = useQueryClient();
	const input = {
		limit: SKILLS_PAGE_SIZE,
		offset: (search.page - 1) * SKILLS_PAGE_SIZE,
		query: search.q.trim() || undefined,
	};

	const schedules = useQuery({
		...skillSchedulesQueryOptions(input),
		staleTime: 60_000,
	});

	// Schedule pages need the complete definition inventory to resolve every
	// skill title; paging this lookup with the schedules leaves names unresolved.
	const definitions = useQuery(
		workflowDefinitionsQueryOptions(TRIGGER_DEFINITION_LOOKUP_LIMIT),
	);

	// Degrades gracefully — rows render without last-run chips when this fails.
	const health = useQuery({
		...workflowDefinitionHealthQueryOptions(TRIGGER_DEFINITION_LOOKUP_LIMIT),
		staleTime: 60_000,
	});

	const tediNames = useTediNames();
	const [editing, setEditing] = useState<SkillSchedule | null>(null);
	const [notices, setNotices] = useState<Record<string, string>>({});
	const [runToConfirm, setRunToConfirm] = useState<RunNowInput | null>(null);
	const timezone =
		osTimeZone() ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
	const update = useUpdateSkillSchedule((result) =>
		setNotices((current) => ({
			...current,
			[result.skillId]: scheduleUpdateConfirmation(result, timezone),
		})),
	);

	const definitionsBySkillId = useMemo(
		() => dynamicDefinitionsBySkillId(definitions.data?.definitions ?? []),
		[definitions.data],
	);

	const healthByDefinitionId = useMemo(() => {
		const map: Record<string, WorkflowDefinitionHealth> = {};
		for (const entry of health.data?.health ?? []) {
			map[entry.definitionId] = entry;
		}
		return map;
	}, [health.data]);

	const runNow = useMutation({
		mutationFn: (input: RunNowInput) =>
			osApi.skills.runWorkflow({
				...input,
				reason: "Operator run-now from the Tedix OS Triggers surface",
			}),
		onError: (error, input) => {
			if (
				!input.confirmDestructive &&
				orpcErrorCode(error) === "PRECONDITION_FAILED" &&
				isRecord(error) &&
				isRecord(error.data) &&
				typeof error.data.skillRevision === "number"
			) {
				setRunToConfirm({
					...input,
					expectedSkillRevision: error.data.skillRevision,
				});
			}
		},
		onSuccess: () => setRunToConfirm(null),
		onSettled: () => {
			queryClient.invalidateQueries({ queryKey: osQueryKeys.skillRuns() });
			queryClient.invalidateQueries({
				queryKey: osQueryKeys.skillSchedules(),
			});
			queryClient.invalidateQueries({
				queryKey: workflowDefinitionHealthQueryOptions(
					TRIGGER_DEFINITION_LOOKUP_LIMIT,
				).queryKey,
			});
		},
	});

	// The schedules query excludes archived skills before counting and paging.
	const rows = useMemo(
		() => sortTriggers(schedules.data?.schedules ?? []),
		[schedules.data],
	);

	return (
		<div className="grid gap-3">
			<SectionEyebrow
				title="Triggers"
				count={schedules.data ? rows.length : undefined}
			/>
			{schedules.isPending && <ListSkeleton />}
			{schedules.isError && (
				<LoadError
					title="Triggers are unavailable"
					error={schedules.error}
					onRetry={() => {
						void schedules.refetch();
					}}
					retrying={schedules.isFetching}
				/>
			)}
			{schedules.data && rows.length === 0 && <TriggersEmpty />}
			{schedules.data && rows.length > 0 && (
				<ul className="m-0 grid list-none gap-1 p-0">
					{rows.map((schedule) => {
						const definition = definitionsBySkillId[schedule.skillId];
						return (
							<TriggerRow
								key={schedule.id}
								schedule={schedule}
								definition={definition}
								health={
									definition ? healthByDefinitionId[definition.id] : undefined
								}
								tediNames={tediNames}
								runPending={runNow.isPending || runToConfirm !== null}
								onRunNow={() =>
									runNow.mutate({
										skillId: schedule.skillId,
										tediId: schedule.tediId,
										params: schedule.params,
										idempotencyKey: crypto.randomUUID(),
										confirmDestructive: false,
									})
								}
								controlPending={
									update.isPending && update.variables?.id === schedule.skillId
								}
								onToggle={() =>
									update.mutate({
										id: schedule.skillId,
										enabled: !schedule.enabled,
									})
								}
								onEdit={() => setEditing(schedule)}
								notice={notices[schedule.skillId]}
							/>
						);
					})}
				</ul>
			)}
			{schedules.data && schedules.data.total > SKILLS_PAGE_SIZE ? (
				<Pagination
					className="flex-col items-stretch gap-3 border-kumo-hairline border-t pt-3 sm:flex-row sm:items-center"
					page={search.page}
					perPage={SKILLS_PAGE_SIZE}
					totalCount={schedules.data.total}
					setPage={onPageChange}
				>
					<Pagination.Info />
					<Pagination.Controls controls="simple" />
				</Pagination>
			) : null}
			{/* role="alert"/"status" is a raw HTML attribute; Text's own `role`
			    prop is the Tedix type role and shadows it, so these stay plain
			    elements rather than losing the ARIA announcement. */}
			{runNow.isError && runToConfirm === null && (
				<p className="m-0 text-kumo-danger type-tedix-body" role="alert">
					{errorMessage(runNow.error, "The run could not be started.")}
				</p>
			)}
			{runNow.isSuccess && (
				<p className="m-0 text-kumo-subtle type-tedix-body" role="status">
					{runNow.data.deduplicated
						? "This run is already going; nothing new started. "
						: "Run started. "}
					<Link href={`/work/runs/${runNow.data.runId}`}>Open the run</Link>
				</p>
			)}
			{update.isError && (
				<p className="m-0 text-kumo-danger type-tedix-body" role="alert">
					{errorMessage(update.error, "The schedule could not be saved.")}
				</p>
			)}
			<ConfirmDialog
				open={runToConfirm !== null}
				onOpenChange={(open) => {
					if (!open) {
						setRunToConfirm(null);
						runNow.reset();
					}
				}}
				title="Run this skill now?"
				description="This skill can make changes you may not be able to undo."
				confirmLabel="Run skill"
				pendingLabel="Starting…"
				isPending={runNow.isPending}
				error={runNow.variables?.confirmDestructive ? runNow.error : undefined}
				destructive
				onConfirm={() => {
					if (runToConfirm) {
						runNow.mutate({ ...runToConfirm, confirmDestructive: true });
					}
				}}
			/>
			{editing ? (
				<SkillScheduleDialog
					schedule={editing}
					timeZone={timezone}
					close={() => setEditing(null)}
				/>
			) : null}
		</div>
	);
}
