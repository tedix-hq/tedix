import { decisionText } from "@/shared/os-copy-decisions";
import { useQuery } from "@tanstack/react-query";
import type { AgentDecisionOutcome } from "@tedix/api-contract/schemas/agent-decisions";
import { Badge, type BadgeVariant } from "@/components/kumo/badge";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import { SectionTitle } from "@/components/kumo/page";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import {
	WorkListSkeleton,
	WorkReadFailure,
} from "@/components/work-surface-primitives";
import { osQuery } from "@/lib/os-query-options";
import { absoluteTime } from "@/lib/time";

const OUTCOMES: Record<
	AgentDecisionOutcome,
	{ label: string; variant: BadgeVariant }
> = {
	worked: { label: "Worked", variant: "success" },
	partial: { label: "Partly worked", variant: "warning" },
	reverted: { label: "Undone", variant: "error" },
};

export function AgentDecisions() {
	return (
		<Collapsible className="mx-auto w-full max-w-3xl px-4 pb-2">
			<CollapsibleDefaultTrigger>
				{decisionText("Decided by agents")}
			</CollapsibleDefaultTrigger>
			<CollapsibleDefaultContent>
				<AgentDecisionList />
			</CollapsibleDefaultContent>
		</Collapsible>
	);
}

function AgentDecisionList() {
	const { data, error, isPending, isError, isFetching, refetch } = useQuery(
		osQuery.decisionGraph.listAgentDecisions.queryOptions({
			input: { limit: 50 },
		}),
	);
	if (isPending) return <WorkListSkeleton label="Reading agent decisions" />;
	if (isError)
		return (
			<WorkReadFailure
				title="Agent decisions could not be loaded"
				error={error}
				onRetry={refetch}
				retrying={isFetching}
			/>
		);
	if (!data.decisions.length)
		return (
			<Text tone="secondary">No agent decisions in the past 24 hours.</Text>
		);

	return (
		<div className="grid gap-3 pb-3">
			<Text tone="secondary" role="caption">
				Past 24 hours · Up to 50 decisions
			</Text>
			<ul aria-label="Recent agent decisions" className="grid gap-2">
				{data.decisions.map((decision) => {
					const outcome = decision.outcome;
					const badge = outcome && OUTCOMES[outcome.outcome];
					return (
						<Surface
							key={decision.id}
							render={<li />}
							className="grid gap-1 p-3"
						>
							<div className="flex flex-wrap items-start justify-between gap-2">
								<Text role="label" className="min-w-0 wrap-anywhere">
									{decision.question}
								</Text>
								<Badge variant={badge?.variant ?? "secondary"}>
									{badge?.label ?? "Outcome pending"}
								</Badge>
							</div>
							<Text className="wrap-anywhere">{decision.chosen.label}</Text>
							{outcome && (
								<Text tone="secondary" className="wrap-anywhere">
									{outcome.evidence}
								</Text>
							)}
							<Text role="caption" tone="secondary" className="wrap-anywhere">
								{decision.agent.name} ·{" "}
								<time dateTime={decision.occurredAt}>
									{absoluteTime(decision.occurredAt)}
								</time>
							</Text>
						</Surface>
					);
				})}
			</ul>
			{data.classes.length > 0 && (
				<div className="grid gap-1">
					<SectionTitle>How these kinds of decisions are going</SectionTitle>
					<ul className="grid gap-1">
						{data.classes.map(({ classId, sentence }) => (
							<li key={classId}>
								<Text tone="secondary" className="wrap-anywhere">
									{sentence}
								</Text>
							</li>
						))}
					</ul>
				</div>
			)}
		</div>
	);
}
