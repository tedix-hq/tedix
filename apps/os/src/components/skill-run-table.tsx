import type { SkillRunSummary } from "@tedix/api-contract/schemas/skill-run-schemas";
import { RunStatusChip } from "@/components/activity-runs";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Empty } from "@/components/kumo/empty";
import { Link } from "@/components/kumo/link";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/kumo/table";
import { Text } from "@/components/kumo/text";
import {
	CancelStuckRun,
	DeleteRunData,
	SensitiveDataLock,
} from "@/components/skill-run-controls";
import { SkillRunDiagnostics } from "@/components/skill-run-diagnostics";
import { skillRunGivenLine } from "@/components/skill-run-given";
import { useOsFormattingPreferences } from "@/lib/format";
import {
	SKILL_RUN_TRIGGER_LABELS,
	canDeleteSkillRunData,
	isRevokedSkillRun,
	isStuckSkillRun,
	skillRunResultLine,
} from "@/lib/skill-runs-search";
import {
	absoluteTime,
	formatDurationBetween,
	normalizeD1Timestamp,
	relativeTime,
} from "@/lib/time";

export function SkillRunTable({
	runs,
	filtered = false,
	statusOnly = filtered,
	page = 1,
	canCancel = false,
	canClearLock = false,
	onRunAgain,
}: {
	runs: readonly SkillRunSummary[];
	filtered?: boolean;
	/** The status is the only filter set. */
	statusOnly?: boolean;
	page?: number;
	/** Offer "Stop run" on a stuck run and "Delete run data" on an ended one. */
	canCancel?: boolean;
	/** Offer "Clear lock" on a run that read sensitive data. */
	canClearLock?: boolean;
	/** Offer "Run again" on each run. */
	onRunAgain?: (run: SkillRunSummary) => void;
}) {
	useOsFormattingPreferences();
	if (runs.length === 0)
		return (
			<Empty
				appearance="inline"
				title="No runs to show"
				description={
					page > 1
						? "There are no older runs."
						: !filtered
							? "This skill has not run yet."
							: statusOnly
								? "No runs match this status."
								: "No runs match these filters."
				}
			/>
		);
	const now = new Date();
	return (
		<Table scrollLabel="Skill runs" mobileLayout="stacked">
			<TableHeader>
				<TableRow>
					<TableHead scope="col">Run</TableHead>
					<TableHead scope="col">Started by</TableHead>
					<TableHead scope="col">Time</TableHead>
					<TableHead scope="col">Duration</TableHead>
					<TableHead scope="col">Result</TableHead>
				</TableRow>
			</TableHeader>
			<TableBody>
				{runs.map((run) => {
					const stuck = isStuckSkillRun(run, now);
					const result = skillRunResultLine(run, now);
					const given = isRevokedSkillRun(run)
						? null
						: skillRunGivenLine(run.params);
					const started = run.startedAt
						? normalizeD1Timestamp(run.startedAt)
						: null;
					return (
						<TableRow key={run.id} data-run-id={run.id}>
							<TableCell label="Run">
								<span className="inline-flex flex-wrap items-center gap-2">
									<Link
										variant="record"
										href={`/work/runs/${run.id}`}
										className="inline-flex min-h-11 items-center"
									>
										<RunStatusChip status={run.status} />
									</Link>
									{stuck ? <Badge variant="warning">Stuck</Badge> : null}
									{isRevokedSkillRun(run) ? (
										<Badge variant="secondary">Revoked</Badge>
									) : null}
								</span>
								{run.skillRevision != null ? (
									<Text role="label" tone="secondary">
										Version {run.skillRevision}
									</Text>
								) : null}
							</TableCell>
							<TableCell label="Started by">
								{run.trigger ? (
									SKILL_RUN_TRIGGER_LABELS[run.trigger]
								) : (
									<Text as="span" tone="secondary">
										Not recorded
									</Text>
								)}
							</TableCell>
							<TableCell label="Time">
								{started ? (
									<time dateTime={run.startedAt!} title={absoluteTime(started)}>
										{run.status === "skipped" ? "Due " : ""}
										{relativeTime(started)}
									</time>
								) : (
									"Not started"
								)}
							</TableCell>
							<TableCell label="Duration" className="tabular-nums">
								{run.status === "skipped"
									? "—"
									: (formatDurationBetween(run.startedAt, run.completedAt) ??
										"—")}
							</TableCell>
							<TableCell
								label="Result"
								className="max-w-[28rem] whitespace-normal"
							>
								{result ? (
									<Text
										as="span"
										tone={result.tone}
										className="line-clamp-2 break-words"
										title={result.text}
									>
										{result.text}
									</Text>
								) : (
									"—"
								)}
								{given ? (
									<Text
										as="p"
										role="label"
										tone="secondary"
										className="m-0 mt-0.5 line-clamp-4 break-words"
										title={given}
									>
										Given — {given}
									</Text>
								) : null}
								{run.status === "failed" &&
								run.errorPreview &&
								!isRevokedSkillRun(run) ? (
									<div className="mt-1">
										<SkillRunDiagnostics error={run.errorPreview} />
									</div>
								) : null}
								<SensitiveDataLock runId={run.id} canClear={canClearLock} />
								<div className="mt-1.5 flex flex-wrap gap-2 empty:hidden max-md:justify-end">
									{stuck && canCancel ? (
										<CancelStuckRun runId={run.id} />
									) : null}
									{onRunAgain ? (
										<Button
											variant="secondary"
											size="sm"
											onClick={() => onRunAgain(run)}
										>
											Run again
										</Button>
									) : null}
									{canCancel && canDeleteSkillRunData(run) ? (
										<DeleteRunData run={run} />
									) : null}
								</div>
							</TableCell>
						</TableRow>
					);
				})}
			</TableBody>
		</Table>
	);
}
