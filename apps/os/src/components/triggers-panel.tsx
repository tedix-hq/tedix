import { OS_COPY } from "@/shared/os-copy";
import { Alarm, Play } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { SkillSchedule } from "@tedix/api-contract/schemas/skill-run-schemas";
import type {
	WorkflowDefinition,
	WorkflowDefinitionHealth,
} from "@tedix/api-contract/contracts/workflows";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { useMemo, useState } from "react";
import { RunStatusChip } from "@/components/activity-runs";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { IconFrame } from "@/components/kumo/icon-frame";
import { CopyableId } from "@/components/kumo/page-shell";
import {
	Empty,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
} from "@/components/kumo/empty";
import { ListSkeleton } from "@/components/list-skeleton";
import { SectionEyebrow } from "@/components/section-eyebrow";
import { SkillChip } from "@/components/skill-chip";
import {
	SkillScheduleDialog,
	scheduleUpdateConfirmation,
	useUpdateSkillSchedule,
} from "@/components/skill-schedule-controls";
import { Text } from "@/components/kumo/text";
import { Pagination } from "@/components/kumo/pagination";
import { osApi } from "@/lib/api";
import { osQueryKeys } from "@/lib/os-query-options";
import {
	skillSchedulesQueryOptions,
	workflowDefinitionHealthQueryOptions,
	workflowDefinitionsQueryOptions,
} from "@/lib/query-options/skills";
import { errorMessage, orpcErrorCode } from "@/lib/orpc-error";
import { absoluteTime, relativeTime } from "@/lib/time";
import { useOsFormattingPreferences, osTimeZone } from "@/lib/format";
import { useTediNames } from "@/lib/use-tedi-names";
import { SKILLS_PAGE_SIZE, type SkillsSearch } from "@/lib/skills-search";

const TRIGGER_DEFINITION_LOOKUP_LIMIT = 200;

// Shared with the sibling catalog/workflow sections on the Skills surface —
// identical query keys mean React Query dedupes the reads across sections.

// ---------------------------------------------------------------------------
// Pure helpers (exported for tests)
// ---------------------------------------------------------------------------

const DAY_NAMES = OS_COPY.weekdays;

const DAY_ALIASES: Record<string, number> = {
	sun: 0,
	mon: 1,
	tue: 2,
	wed: 3,
	thu: 4,
	fri: 5,
	sat: 6,
};

function parseDayToken(token: string): number | null {
	if (/^\d+$/.test(token)) {
		const value = Number(token);
		// Both 0 and 7 mean Sunday in cron.
		return value <= 7 ? value % 7 : null;
	}
	const alias = DAY_ALIASES[token.slice(0, 3).toLowerCase()];
	return alias === undefined ? null : alias;
}

function dayName(day: number): string {
	return DAY_NAMES[day] ?? "?";
}

/** "9 AM", "6:30 PM", "12 AM" — the OS 12-hour dialect without :00 noise. */
function timeOfDay(hour: number, minute: number): string {
	const suffix = hour < 12 ? "AM" : "PM";
	const displayHour = hour % 12 === 0 ? 12 : hour % 12;
	return minute === 0
		? `${displayHour} ${suffix}`
		: `${displayHour}:${String(minute).padStart(2, "0")} ${suffix}`;
}

function dowPhrase(dow: string): string | null {
	const range = /^([^,\-\s]+)-([^,\-\s]+)$/.exec(dow);
	if (range?.[1] !== undefined && range[2] !== undefined) {
		const from = parseDayToken(range[1]);
		const to = parseDayToken(range[2]);
		if (from === null || to === null) return null;
		if (from === 1 && to === 5) return "weekdays";
		return `${dayName(from)} through ${dayName(to)}`;
	}
	if (dow.includes(",")) {
		const days: number[] = [];
		for (const token of dow.split(",")) {
			const day = parseDayToken(token);
			if (day === null) return null;
			days.push(day);
		}
		const unique = new Set(days);
		if (unique.size === 2 && unique.has(0) && unique.has(6)) return "weekends";
		return `on ${days.map(dayName).join(", ")}`;
	}
	const day = parseDayToken(dow);
	return day === null ? null : `weekly on ${dayName(day)}`;
}

/**
 * Human-readable cadence for the common 5-field cron shapes; anything the
 * translator does not fully understand renders as the raw expression — an
 * honest fallback beats a wrong paraphrase.
 */
export function cronToHuman(cron: string): string {
	const fields = cron.trim().split(/\s+/);
	if (fields.length !== 5) return cron;
	const [minute, hour, dayOfMonth, month, dayOfWeek] = fields as [
		string,
		string,
		string,
		string,
		string,
	];
	// Month restrictions are rare enough that paraphrasing risks lying.
	if (month !== "*") return cron;

	const minuteStep = /^\*\/(\d+)$/.exec(minute)?.[1];
	const hourStep = /^\*\/(\d+)$/.exec(hour)?.[1];
	const fixedMinute = /^\d+$/.test(minute) ? Number(minute) : null;
	const fixedHour = /^\d+$/.test(hour) ? Number(hour) : null;
	if (fixedMinute !== null && fixedMinute > 59) return cron;
	if (fixedHour !== null && fixedHour > 23) return cron;

	if (dayOfMonth === "*" && dayOfWeek === "*") {
		if (minute === "*" && hour === "*") return "every minute";
		if (minuteStep && hour === "*") return `every ${minuteStep} minutes`;
		if (fixedMinute !== null && hour === "*") {
			return `hourly at :${String(fixedMinute).padStart(2, "0")}`;
		}
		if (fixedMinute === 0 && hourStep) return `every ${hourStep} hours`;
		if (fixedMinute !== null && fixedHour !== null) {
			return `daily at ${timeOfDay(fixedHour, fixedMinute)}`;
		}
		return cron;
	}

	if (fixedMinute === null || fixedHour === null) return cron;
	const at = timeOfDay(fixedHour, fixedMinute);
	if (dayOfMonth === "*") {
		const phrase = dowPhrase(dayOfWeek);
		return phrase === null ? cron : `${phrase} at ${at}`;
	}
	if (dayOfWeek === "*" && /^\d+$/.test(dayOfMonth)) {
		return `monthly on day ${Number(dayOfMonth)} at ${at}`;
	}
	// Combined day-of-month + day-of-week semantics are OR in cron — too
	// subtle to paraphrase.
	return cron;
}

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

// ---------------------------------------------------------------------------
// Pure presentational subcomponents (exported for tests)
// ---------------------------------------------------------------------------

function TriggerRow({
	schedule,
	definition,
	health,
	tediNames = {},
	runPending = false,
	onRunNow,
	controlPending = false,
	onToggle,
	onEdit,
	notice,
}: {
	schedule: SkillSchedule;
	/** undefined = the workflow catalog has no dynamic definition for this skill. */
	definition?: WorkflowDefinition;
	/** undefined = the health read has not resolved; render no last-run chip. */
	health?: WorkflowDefinitionHealth;
	tediNames?: Record<string, string>;
	runPending?: boolean;
	onRunNow?: () => void;
	/** True while this schedule's on/off write is in flight. */
	controlPending?: boolean;
	onToggle?: () => void;
	/** Opens the change-time dialog for this schedule. */
	onEdit?: () => void;
	/** Plain-English result of the last schedule write on this row. */
	notice?: string;
}) {
	useOsFormattingPreferences();
	const title =
		definition?.title ||
		(definition?.kind === "dynamic_skill" && definition.skillSlug);
	const owner = tediNames[schedule.tediId] ?? "a tedi";
	const latestRun = health?.latestRun ?? null;
	const hasFutureRun = Date.parse(schedule.nextFireAt) > Date.now();
	const timeZone =
		osTimeZone() ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
	const nextRun = `${absoluteTime(schedule.nextFireAt)} (${timeZone})`;
	return (
		<li className="flex min-h-14 min-w-0 flex-wrap items-start gap-3 rounded-lg px-3 py-2.5">
			<IconFrame aria-hidden>
				<Alarm size={18} />
			</IconFrame>
			<span
				data-testid="trigger-row-text"
				className="grid min-w-0 flex-[1_1_14rem] gap-1"
			>
				<span className="flex flex-wrap items-center gap-1.5">
					<SkillChip tone={schedule.enabled ? "active" : "neutral"}>
						{schedule.enabled ? "On" : "Off"}
					</SkillChip>
					{latestRun ? <RunStatusChip status={latestRun.status} /> : null}
					{schedule.enabled && schedule.lastError != null ? (
						<SkillChip tone="warn">Last fire failed</SkillChip>
					) : null}
					{schedule.enabled && schedule.lastBudgetBlockedAt != null ? (
						<SkillChip tone="warn">Budget blocked</SkillChip>
					) : null}
				</span>
				<Text
					as="strong"
					role="body"
					weight="medium"
					className="break-words tracking-[-0.2px] sm:truncate"
				>
					{title || "Skill name not listed"}
				</Text>
				{!title ? (
					<span>
						<CopyableId value={schedule.skillId} label="skill ID" />
					</span>
				) : null}
				<Text
					as="span"
					role="label"
					tone="secondary"
					className="tracking-[-0.1px]"
				>
					{cronToHuman(schedule.cron)}
					{" (UTC) · "}
					{!schedule.enabled ? (
						"Paused · not scheduled"
					) : hasFutureRun ? (
						<>
							{"next run "}
							<time dateTime={schedule.nextFireAt} title={nextRun}>
								{nextRun}
							</time>
						</>
					) : (
						"Next run unavailable"
					)}
					{" · "}
					{owner}
					{schedule.lastFireAt ? (
						<>
							{" · last fired "}
							<time
								dateTime={schedule.lastFireAt}
								title={absoluteTime(schedule.lastFireAt)}
							>
								{relativeTime(schedule.lastFireAt)}
							</time>
						</>
					) : null}
				</Text>
			</span>
			<span
				data-testid="trigger-row-actions"
				className="flex w-full flex-wrap items-center gap-2 sm:ml-auto sm:w-auto sm:shrink-0 sm:justify-end sm:self-center"
			>
				<Button
					size="sm"
					variant="outline"
					disabled={controlPending}
					onClick={() => onEdit?.()}
				>
					Change time
				</Button>
				<Button
					size="sm"
					variant="outline"
					disabled={controlPending}
					onClick={() => onToggle?.()}
				>
					{schedule.enabled ? "Turn off" : "Turn on"}
				</Button>
				<Button
					size="sm"
					variant="outline"
					icon={<Play size={14} />}
					disabled={runPending}
					onClick={() => onRunNow?.()}
				>
					Run now
				</Button>
			</span>
			{notice ? (
				<Text
					as="span"
					role="label"
					tone="secondary"
					className="m-0 w-full tracking-[-0.1px]"
					aria-live="polite"
				>
					{notice}
				</Text>
			) : null}
		</li>
	);
}

function TriggersEmpty() {
	return (
		<Empty appearance="quiet">
			<EmptyHeader>
				<EmptyMedia variant="icon">
					<Alarm size={20} />
				</EmptyMedia>
				<EmptyTitle>No ambient triggers yet</EmptyTitle>
				<EmptyDescription>
					Triggers come from skill schedules — record or improve a skill with a
					schedule in its manifest and it fires here on cadence.
				</EmptyDescription>
			</EmptyHeader>
		</Empty>
	);
}

// ---------------------------------------------------------------------------
// Panel
// ---------------------------------------------------------------------------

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
						? "This run is already going; nothing new started."
						: "Run started. Follow it in Activity."}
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
					close={() => setEditing(null)}
				/>
			) : null}
		</div>
	);
}
