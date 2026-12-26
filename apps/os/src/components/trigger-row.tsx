import { Alarm, Play } from "@phosphor-icons/react";
import type {
	WorkflowDefinition,
	WorkflowDefinitionHealth,
} from "@tedix/api-contract/contracts/workflows";
import type { SkillSchedule } from "@tedix/api-contract/schemas/skill-run-schemas";
import { RunStatusChip } from "@/components/activity-runs";
import { Button } from "@/components/kumo/button";
import { IconFrame } from "@/components/kumo/icon-frame";
import { Link } from "@/components/kumo/link";
import { CopyableId } from "@/components/kumo/page-shell";
import { Text } from "@/components/kumo/text";
import { SkillChip } from "@/components/skill-chip";
import { osTimeZone, useOsFormattingPreferences } from "@/lib/format";
import { scheduleText } from "@/lib/skill-schedule-words";
import { absoluteTime, relativeTime } from "@/lib/time";

export function TriggerRow({
	schedule,
	definition,
	health,
	tediNames,
	runPending,
	onRunNow,
	controlPending,
	onToggle,
	onEdit,
	notice,
}: {
	schedule: SkillSchedule;
	definition?: WorkflowDefinition;
	health?: WorkflowDefinitionHealth;
	tediNames: Record<string, string>;
	runPending: boolean;
	onRunNow: () => void;
	controlPending: boolean;
	onToggle: () => void;
	onEdit: () => void;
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
						<SkillChip tone="warn">Last run failed</SkillChip>
					) : null}
					{schedule.enabled && schedule.lastBudgetBlockedAt != null ? (
						<SkillChip tone="warn">Held back by the spending limit</SkillChip>
					) : null}
				</span>
				<Text
					as="strong"
					role="body"
					weight="medium"
					className="break-words tracking-[-0.2px] sm:truncate"
				>
					<Link variant="record" href={`/skills/${schedule.skillId}`}>
						{title || "Skill name not listed"}
					</Link>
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
					{scheduleText(
						schedule.cron,
						schedule.nextFireAt,
						timeZone,
						schedule.runsAt,
					)}
					{" · "}
					{!schedule.enabled ? (
						"no runs planned"
					) : hasFutureRun ? (
						<>
							{"next run "}
							<time dateTime={schedule.nextFireAt} title={timeZone}>
								{absoluteTime(schedule.nextFireAt)}
							</time>
						</>
					) : (
						"next run unavailable"
					)}
					{" · "}
					{owner}
					{schedule.lastFireAt ? (
						<>
							{" · last ran "}
							<time
								dateTime={schedule.lastFireAt}
								title={absoluteTime(schedule.lastFireAt)}
							>
								{relativeTime(schedule.lastFireAt)}
							</time>
							{schedule.lastRunId ? (
								<>
									{" · "}
									<Link href={`/work/runs/${schedule.lastRunId}`}>
										See last run
									</Link>
								</>
							) : null}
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
					onClick={onEdit}
				>
					Change time
				</Button>
				<Button
					size="sm"
					variant="outline"
					disabled={controlPending}
					onClick={onToggle}
				>
					{schedule.enabled ? "Turn off" : "Turn on"}
				</Button>
				<Button
					size="sm"
					variant="outline"
					icon={<Play size={14} />}
					disabled={runPending}
					onClick={onRunNow}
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
