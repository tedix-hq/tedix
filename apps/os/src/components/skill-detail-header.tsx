import { Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import type { SkillEntry } from "@tedix/api-contract/schemas/cognitive";
import { skillDeclaresReadOnly } from "@tedix/api-contract/utils/skill-frontmatter";
import { DetailUnavailable } from "@/components/detail-unavailable";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Empty } from "@/components/kumo/empty";
import {
	DetailFact,
	DetailFacts,
	DetailLayout,
} from "@/components/kumo/page-shell";
import { skillBack } from "@/components/skill-detail-params";
import { isNotFoundError } from "@/lib/orpc-error";
import {
	skillRunsQueryOptions,
	skillRunStatusQueryOptions,
	skillSpecificSchedulesQueryOptions,
} from "@/lib/query-options/skills";
import {
	skillDraftReason,
	type SkillDraftReason,
} from "@/lib/skill-draft-reason";
import { skillStatus } from "@/lib/skill-status";
import { formatScheduleTimestamp } from "@/lib/time";
import { useTediNames } from "@/lib/use-tedi-names";
import { useOsOperationalContext } from "@/lib/use-os-preferences";

export function useSkillDetailHeader(
	skillId: string,
	skill: SkillEntry | null | undefined,
) {
	const context = useOsOperationalContext();
	const role = context.data?.authority.role;
	const isOwnerOrAdmin = role === "owner" || role === "admin";
	const canTurnBackOn = skill?.lifecycleState === "draft" && isOwnerOrAdmin;
	// A draft says why it is a draft; the reads are the ones its tabs use.
	const isDraft = skill?.lifecycleState === "draft";
	const draftRuns = useQuery({
		...skillRunsQueryOptions(skillId),
		enabled: isDraft,
	});
	const draftSchedules = useQuery(skillSpecificSchedulesQueryOptions(skillId));
	const tediNames = useTediNames();
	const draftBeforeError = skill
		? skillDraftReason({
				skill,
				runs: draftRuns.data?.runs,
				schedules: draftSchedules.data?.schedules,
				canTurnOn: Boolean(canTurnBackOn),
			})
		: null;
	const failedRunId = draftBeforeError?.lastFailedRunId ?? null;
	const failedRun = useQuery({
		...skillRunStatusQueryOptions(failedRunId ?? ""),
		enabled: Boolean(failedRunId),
	});
	const draft =
		skill && draftBeforeError
			? skillDraftReason({
					skill,
					runs: draftRuns.data?.runs,
					schedules: draftSchedules.data?.schedules,
					lastError: failedRun.data?.error,
					canTurnOn: Boolean(canTurnBackOn),
				})
			: null;
	const status = skill ? skillStatus(skill, draft) : null;
	const enabledSchedules =
		draftSchedules.data?.schedules.filter((schedule) => schedule.enabled) ?? [];
	const pausedTediName = enabledSchedules.find(
		(schedule) => schedule.pausedTediName,
	)?.pausedTediName;
	const nextRun = isDraft
		? null
		: enabledSchedules
				.filter((schedule) => !schedule.pausedTediName)
				.map((schedule) => schedule.nextFireAt)
				.sort()[0];
	const owner = skill?.tediId ? tediNames[skill.tediId] : undefined;
	return {
		role,
		isOwnerOrAdmin,
		canTurnBackOn,
		isDraft,
		draft,
		status,
		nextRun,
		pausedTediName,
		owner,
	};
}

export function SkillDetailUnavailable({
	detail,
}: {
	detail: {
		error: unknown;
		refetch: () => unknown;
		isFetching: boolean;
	};
}) {
	return (
		<DetailLayout
			back={skillBack}
			error={
				detail.error == null || isNotFoundError(detail.error) ? (
					<Empty
						title="Skill not found"
						description="Open All skills to find another skill."
						contents={
							<Button render={<Link to="/skills" />}>Open All skills</Button>
						}
					/>
				) : (
					<DetailUnavailable
						resource="Skill"
						error={detail.error}
						onRetry={() => detail.refetch()}
						retrying={detail.isFetching}
					/>
				)
			}
		/>
	);
}

export function SkillStatusLine({
	status,
}: {
	status: NonNullable<ReturnType<typeof skillStatus>>;
}) {
	return (
		<>
			<Badge
				variant={
					status.tone === "success" || status.tone === "warning"
						? status.tone
						: "secondary"
				}
			>
				{status.label}
			</Badge>
			{status.reason ? ` ${status.reason}` : ""}
		</>
	);
}

export function SkillDetailSummary({
	skill,
	owner,
	nextRun,
	pausedTediName,
}: {
	skill: SkillEntry;
	owner: string | undefined;
	nextRun: string | null | undefined;
	pausedTediName: string | null | undefined;
}) {
	return (
		<DetailFacts>
			{skill.tediId ? (
				<DetailFact label="Owner">{owner ?? "A tedi"}</DetailFact>
			) : null}
			<DetailFact label="Version">{skill.revision}</DetailFact>
			{skillDeclaresReadOnly(skill.content) ? (
				<DetailFact label="Skill declaration">Changes nothing</DetailFact>
			) : null}
			{pausedTediName ? (
				<DetailFact label="Schedule">Paused with {pausedTediName}</DetailFact>
			) : null}
			{nextRun ? (
				<DetailFact label="Next run">
					<time dateTime={nextRun}>{formatScheduleTimestamp(nextRun)}</time>
				</DetailFact>
			) : null}
		</DetailFacts>
	);
}

export function SkillDraftAlert({ draft }: { draft: SkillDraftReason }) {
	return (
		<Alert
			variant={draft.kind === "failed_runs" ? "warning" : "info"}
			aria-label="Why this skill is a draft"
		>
			<AlertTitle>{draft.title}</AlertTitle>
			<AlertDescription className="grid gap-2 text-pretty">
				{draft.why.map((line) => (
					<div key={line} className="[overflow-wrap:anywhere]">
						{line}
					</div>
				))}
				{draft.lastFailedRunId ? (
					<div>
						<Link
							to="/work/runs/$runId"
							params={{ runId: draft.lastFailedRunId }}
						>
							Open the failed run
						</Link>
					</div>
				) : null}
				<div>
					<span className="font-medium">What to do next</span>
					<ol className="m-0 mt-1 grid list-decimal gap-1 pl-5">
						{draft.next.map((step) => (
							<li key={step}>{step}</li>
						))}
					</ol>
				</div>
			</AlertDescription>
		</Alert>
	);
}
