import { useQuery } from "@tanstack/react-query";
import type { SkillRunSummary } from "@tedix/api-contract/schemas/skill-run-schemas";
import { useContext } from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Link } from "@/components/kumo/link";
import { RunAgainContext } from "@/components/skill-run-again-context";
import { skillRunsQueryOptions } from "@/lib/query-options/skills";
import {
	type LatestSkillFailure,
	latestSkillFailure,
} from "@/lib/skill-run-latest-failure";
import {
	hasActiveSkillRun,
	SKILL_RUN_PAGE_SIZE,
	skillRunResultLine,
} from "@/lib/skill-runs-search";
import { useCanManageTedis } from "@/lib/tedi-permissions";
import { absoluteTime, normalizeD1Timestamp, relativeTime } from "@/lib/time";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";

/** Says that a skill is failing now; nothing while its newest run worked. */
export function SkillCurrentFailure({
	skillId,
	onShowFailed,
}: {
	skillId: string;
	onShowFailed?: () => void;
}) {
	const runs = useQuery({
		...skillRunsQueryOptions(skillId, undefined, SKILL_RUN_PAGE_SIZE),
		refetchInterval: (query) =>
			hasActiveSkillRun(query.state.data?.runs ?? []) ? 5_000 : false,
	});
	const canRun = useCanManageTedis();
	const runAgain = useContext(RunAgainContext);
	const failure = latestSkillFailure(
		runs.data?.runs ?? [],
		SKILL_RUN_PAGE_SIZE,
	);
	return failure ? (
		<SkillRunFailureNotice
			failure={failure}
			onRunAgain={canRun ? (runAgain ?? undefined) : undefined}
			onShowFailed={onShowFailed}
		/>
	) : null;
}

/** The failure a skill is in now: why, since when, and how to recover. */
function SkillRunFailureNotice({
	failure: { run, streak, streakMayBeLonger, retrying },
	onRunAgain,
	onShowFailed,
}: {
	failure: LatestSkillFailure;
	onRunAgain?: (run: SkillRunSummary) => void;
	/** Absent while the list already shows failed runs. */
	onShowFailed?: () => void;
}) {
	const ended = run.completedAt ?? run.startedAt;
	const at = ended ? normalizeD1Timestamp(ended) : null;
	const reason = skillRunResultLine(run)?.text;
	return (
		<Alert
			variant={retrying ? "warning" : "destructive"}
			data-latest-failure={run.id}
			action={
				<>
					<Button
						size="sm"
						variant="outline"
						render={<Link href={`/work/runs/${run.id}`} variant="plain" />}
					>
						See what failed
					</Button>
					{onRunAgain && !retrying ? (
						<Button size="sm" variant="outline" onClick={() => onRunAgain(run)}>
							Run again
						</Button>
					) : null}
					{onShowFailed ? (
						<Button size="sm" variant="ghost" onClick={onShowFailed}>
							Show failed runs
						</Button>
					) : null}
				</>
			}
		>
			<AlertTitle>
				{streak === 1
					? "The latest run failed"
					: `${streakMayBeLonger ? "At least the" : "The"} last ${streak} runs failed`}
			</AlertTitle>
			<AlertDescription className="grid gap-1">
				{reason ? (
					<span className="line-clamp-3 wrap-anywhere">
						{sanitizeUntrustedText(reason)}
					</span>
				) : null}
				<span>
					{at ? (
						<time dateTime={at} title={absoluteTime(at)}>
							{relativeTime(at)}
						</time>
					) : null}
					{run.failedStep ? (
						<>
							{at ? " · " : ""}Stopped at step{" "}
							{sanitizeUntrustedText(run.failedStep)}
						</>
					) : null}
					{retrying
						? `${at || run.failedStep ? " · " : ""}A newer run is in progress`
						: ""}
				</span>
			</AlertDescription>
		</Alert>
	);
}
