import type { SkillRunSummary } from "@tedix/api-contract/schemas/skill-run-schemas";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Link } from "@/components/kumo/link";
import type { LatestSkillFailure } from "@/lib/skill-run-latest-failure";
import { skillRunResultLine } from "@/lib/skill-runs-search";
import { absoluteTime, normalizeD1Timestamp, relativeTime } from "@/lib/time";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";

/** The failure a skill is in now: why, since when, and how to recover. */
export function SkillRunFailureNotice({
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
