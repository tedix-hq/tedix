import { Brain, Package } from "@phosphor-icons/react";
import { useQuery, type UseQueryResult } from "@tanstack/react-query";
import type { SkillRun } from "@tedix/api-contract/schemas/skill-run-schemas";
import type { SkillWorkflowArtifactSummary } from "@tedix/api-contract/schemas/skill-move-schemas";
import type { RationaleRecord } from "@tedix/api-contract/schemas/rationale-records";
import type { ReactNode } from "react";
import { LoadError } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import {
	Collapsible,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
} from "@/components/kumo/collapsible";
import { Empty } from "@/components/kumo/empty";
import { IconFrame } from "@/components/kumo/icon-frame";
import { Link } from "@/components/kumo/link";
import {
	Collection,
	PageSection,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { SkillRunStepRecordsSection } from "@/components/skill-run-lifecycle";
import { Skeleton } from "@/components/kumo/skeleton";
import { Text } from "@/components/kumo/text";
import { partitionEventGates } from "@/components/run-event-gates";
import { RunEventGateRow, RunToolCallRow } from "@/components/run-trace";
import type { osApi } from "@/lib/api";
import { formatPercent, formatBytes } from "@/lib/format";
import { workItemDetailQueryOptions } from "@/lib/query-options/work";

function RunArtifactRow({
	artifact,
}: {
	artifact: SkillWorkflowArtifactSummary;
}) {
	const detail = [
		artifact.mimeType,
		formatBytes(artifact.sizeBytes),
		artifact.outcome,
		artifact.storage === "r2" ? "stored file" : "inline",
	];
	if (artifact.sha256) detail.push(`sha256 ${artifact.sha256.slice(0, 12)}…`);
	return (
		<li className="flex min-w-0 items-center gap-3 px-3 py-2">
			<IconFrame appearance="fill">
				<Package size={18} />
			</IconFrame>
			<span className="flex min-w-0 flex-1 flex-col gap-0.5 wrap-anywhere">
				<Text as="strong" role="body" tone="strong" weight="medium">
					{artifact.path}
				</Text>
				<Text as="span" role="label" tone="secondary" className="tabular-nums">
					{detail.join(" · ")}
				</Text>
			</span>
		</li>
	);
}

export function RunWorkItemLink({ workItemId }: { workItemId: string }) {
	const work = useQuery({
		...workItemDetailQueryOptions(workItemId),
		retry: false,
	});
	return (
		<Link variant="record" href={`/work/items/${workItemId}`}>
			{work.data?.workItem.title || "Work Item"}
		</Link>
	);
}

function RunRationaleRow({ record }: { record: RationaleRecord }) {
	const detail = [
		record.category,
		`confidence ${formatPercent(record.confidence)}`,
		record.outcomeStatus,
	];
	return (
		<li className="flex min-w-0 items-start gap-3 px-3 py-2">
			<IconFrame appearance="fill">
				<Brain size={18} />
			</IconFrame>
			<span className="flex min-w-0 flex-1 flex-col gap-0.5 wrap-anywhere">
				<Text as="strong" role="body" tone="strong" weight="medium">
					{record.action}
				</Text>
				<Text as="span" role="label">
					{record.rationale}
				</Text>
				<Text as="span" role="label" tone="secondary">
					{detail.join(" · ")}
					{record.workItemId && (
						<>
							{" · "}
							<RunWorkItemLink workItemId={record.workItemId} />
						</>
					)}
				</Text>
			</span>
		</li>
	);
}

export function RunDetailSectionHeader({
	title,
	description,
	count,
}: {
	title: string;
	description: string;
	count?: number;
}) {
	return (
		<SectionHeader>
			<SectionHeading>
				<span className="flex flex-wrap items-center gap-2">
					<SectionTitle>{title}</SectionTitle>
					{count !== undefined ? (
						<Badge variant="secondary">{count}</Badge>
					) : null}
				</span>
				<SectionDescription>{description}</SectionDescription>
			</SectionHeading>
		</SectionHeader>
	);
}

export type QueryState<T> = Pick<
	UseQueryResult<T>,
	"data" | "isPending" | "isError" | "error"
> &
	Partial<Pick<UseQueryResult<T>, "refetch" | "isFetching">>;

function RunEvidenceSection<T>({
	title,
	description,
	items,
	pending = false,
	error,
	onRetry,
	retrying,
	empty,
	renderItem,
}: {
	title: string;
	description: string;
	items?: T[];
	pending?: boolean;
	error?: Error | null;
	onRetry?: () => unknown;
	retrying?: boolean;
	empty: ReactNode;
	renderItem: (item: T) => ReactNode;
}) {
	return (
		<PageSection>
			<RunDetailSectionHeader
				title={title}
				description={description}
				count={items?.length}
			/>
			{pending && (
				<Skeleton
					className="h-14"
					aria-label={`Loading ${title.toLowerCase()}`}
				/>
			)}
			{error && (
				<LoadError
					title={`${title} could not be loaded`}
					error={error}
					onRetry={onRetry}
					retrying={retrying}
				/>
			)}
			{items &&
				(items.length > 0 ? (
					<Collection aria-label={title}>{items.map(renderItem)}</Collection>
				) : typeof empty === "string" ? (
					<Empty appearance="inline" title={empty} />
				) : (
					empty
				))}
		</PageSection>
	);
}

export function RunSupportingRecords({
	inspection,
	artifacts,
	rationale,
}: {
	inspection: Pick<
		Awaited<ReturnType<typeof osApi.skills.inspectWorkflowRun>>,
		"steps" | "toolCalls"
	> & { run: Pick<SkillRun, "id"> };
	artifacts: QueryState<
		Awaited<ReturnType<typeof osApi.skills.listRunArtifacts>>
	>;
	rationale: QueryState<
		Awaited<ReturnType<typeof osApi.rationaleRecords.list>>
	>;
}) {
	const { run, steps, toolCalls } = inspection;
	const eventGates = partitionEventGates(steps);
	const gates = [...eventGates.waiting, ...eventGates.resolved];
	return (
		<Collapsible>
			<CollapsibleDefaultTrigger>
				Tool calls and supporting records
			</CollapsibleDefaultTrigger>
			<CollapsibleDefaultContent>
				<div className="grid gap-6">
					<RunEvidenceSection
						title="Tool calls"
						description="Which tools the run called and what each provider confirmed."
						items={toolCalls}
						empty="This run made no tool calls"
						renderItem={(call) => (
							<RunToolCallRow
								key={`${call.path}:${call.executionEpoch}:${call.count}`}
								call={call}
							/>
						)}
					/>
					<SkillRunStepRecordsSection runId={run.id} />
					<RunEvidenceSection
						title="Event gates"
						description="Where the run waited for a response, and what it received."
						items={gates}
						empty="This run did not wait for an event"
						renderItem={(step) => (
							<RunEventGateRow
								key={`${step.path}:${step.executionEpoch}:${step.count}`}
								step={step}
							/>
						)}
					/>
					<RunEvidenceSection
						title="Artifacts"
						description="Saved output and file integrity records."
						items={artifacts.data?.artifacts}
						pending={artifacts.isPending}
						error={artifacts.isError ? artifacts.error : null}
						onRetry={artifacts.refetch}
						retrying={artifacts.isFetching}
						empty="This run produced no artifacts"
						renderItem={(artifact) => (
							<RunArtifactRow
								key={`${artifact.path}:${artifact.attempt}`}
								artifact={artifact}
							/>
						)}
					/>
					<RunEvidenceSection
						title="Rationale"
						description="Decisions linked to this run."
						items={
							rationale.data &&
							(rationale.data.data ?? []).filter(
								(record) => record.runId === run.id,
							)
						}
						pending={rationale.isPending}
						error={rationale.isError ? rationale.error : null}
						onRetry={rationale.refetch}
						retrying={rationale.isFetching}
						empty="No rationale records reference this run"
						renderItem={(record) => (
							<RunRationaleRow key={record.id} record={record} />
						)}
					/>
				</div>
			</CollapsibleDefaultContent>
		</Collapsible>
	);
}
