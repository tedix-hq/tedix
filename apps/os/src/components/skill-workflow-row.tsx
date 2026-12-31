import { FlowArrow } from "@phosphor-icons/react";
import type {
	WorkflowDefinition,
	WorkflowDefinitionHealth,
} from "@tedix/api-contract/contracts/workflows";
import type { ComponentType } from "react";
import { type CardRunLinkProps, RunLinkChip } from "@/components/chat-cards";
import {
	Empty,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
} from "@/components/kumo/empty";
import { IconFrame } from "@/components/kumo/icon-frame";
import { Text } from "@/components/kumo/text";
import { SkillChip } from "@/components/skill-chip";
import {
	driftTone,
	healthTone,
	workflowMetaLabel,
	workflowSummaryLabel,
} from "@/components/skills-page-labels";
import {
	humanize,
	sentenceCase,
	useOsFormattingPreferences,
} from "@/lib/format";
import { absoluteTime, relativeTime } from "@/lib/time";

export function WorkflowRow({
	definition,
	health,
	tediNames = {},
	LinkComponent,
}: {
	definition: WorkflowDefinition;
	/** undefined = the health read has not resolved; render no health chips. */
	health?: WorkflowDefinitionHealth;
	tediNames?: Record<string, string>;
	LinkComponent?: ComponentType<CardRunLinkProps>;
}) {
	useOsFormattingPreferences();
	const latestRun = health?.latestRun ?? null;
	const latestRunAt = latestRun?.completedAt ?? latestRun?.startedAt ?? null;
	return (
		<li className="flex min-h-16 min-w-0 items-start gap-3 px-4 py-3">
			<IconFrame>
				<FlowArrow size={18} />
			</IconFrame>
			<span className="grid min-w-0 gap-1">
				<span className="flex flex-wrap items-center gap-2">
					<Text
						as="strong"
						role="body"
						weight="medium"
						className="min-w-0 truncate"
					>
						{definition.title}
					</Text>
					<SkillChip tone="neutral">
						{definition.kind === "static_platform"
							? "Tedix platform job"
							: "Skill"}
					</SkillChip>
					{health ? (
						<SkillChip tone={healthTone(health.healthStatus)}>
							{sentenceCase(health.healthStatus)}
						</SkillChip>
					) : null}
					{health && health.driftStatus !== "not_applicable" ? (
						<SkillChip tone={driftTone(health.driftStatus)}>
							{sentenceCase(health.driftStatus)}
						</SkillChip>
					) : null}
				</span>
				<Text
					as="span"
					role="label"
					tone="secondary"
					className="flex flex-wrap items-center gap-2"
				>
					<span
						className="min-w-0 truncate"
						title={workflowMetaLabel(definition, tediNames)}
					>
						{workflowSummaryLabel(definition, tediNames)}
						{latestRun ? (
							<>
								{" · last run "}
								{humanize(latestRun.status)}
								{latestRunAt ? (
									<>
										{" "}
										<time
											dateTime={latestRunAt}
											title={absoluteTime(latestRunAt)}
										>
											{relativeTime(latestRunAt)}
										</time>
									</>
								) : null}
							</>
						) : null}
					</span>
					{/* Run history lives on Activity — skill runs are the runs that
					    inspect there, so only dynamic_skill evidence links. */}
					{latestRun && definition.kind === "dynamic_skill" ? (
						<RunLinkChip runId={latestRun.id} LinkComponent={LinkComponent} />
					) : null}
				</Text>
				{definition.description ? (
					<Text as="span" role="label" tone="secondary" className="truncate">
						{definition.description}
					</Text>
				) : null}
			</span>
		</li>
	);
}

export function WorkflowsEmpty() {
	return (
		<Empty appearance="quiet">
			<EmptyHeader>
				<EmptyMedia variant="icon">
					<FlowArrow size={20} />
				</EmptyMedia>
				<EmptyTitle>No workflows yet</EmptyTitle>
				<EmptyDescription>
					A workflow is a skill whose steps a tedi has written down, so they run
					the same way each time. Its runs show on the skill's page.
				</EmptyDescription>
			</EmptyHeader>
		</Empty>
	);
}
