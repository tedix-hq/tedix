import { ListChecks } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import type { z } from "zod";
import type {
	TenantBehavioralEvalDefinitionSchema,
	TenantBehavioralEvalRunSchema,
	TenantBehavioralEvalRunStatusSchema,
} from "@tedix/api-contract/schemas/tenant-behavioral-evals";
import { type ReactNode, useState } from "react";
import { LoadError } from "@/components/kumo/alert";
import { Badge, type BadgeVariant } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import {
	Empty,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
} from "@/components/kumo/empty";
import {
	PageSection,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import { useOsFormattingPreferences } from "@/lib/format";
import {
	behaviorCheckRunQueryOptions,
	behaviorCheckRunsQueryOptions,
	behaviorChecksQueryOptions,
} from "@/lib/query-options/tedis";
import { operationalContextQueryOptions } from "@/lib/query-options/admin";
import { absoluteTime, relativeTime } from "@/lib/time";

type Definition = z.infer<typeof TenantBehavioralEvalDefinitionSchema>;
type Run = z.infer<typeof TenantBehavioralEvalRunSchema>;
type RunStatus = z.infer<typeof TenantBehavioralEvalRunStatusSchema>;

const STATUS: Record<RunStatus, { label: string; variant: BadgeVariant }> = {
	pending: { label: "Pending", variant: "outline" },
	running: { label: "Running", variant: "info" },
	completed: { label: "Completed", variant: "secondary" },
	failed: { label: "Failed", variant: "error" },
};

function resultLabel(passed: boolean | null) {
	if (passed === null) return null;
	return passed ? (
		<Badge variant="success">Passed</Badge>
	) : (
		<Badge variant="error">Did not pass</Badge>
	);
}

/*
 * Read-only view of the behavior checks defined for one tedi and their recent
 * runs. Access: list, listRuns and getRun need `tedis.read` in the caller's
 * organization. Starting or advancing a run is a write and is not offered here.
 */
export function TediBehaviorChecks({ tediId }: { tediId: string }) {
	useOsFormattingPreferences();
	const context = useQuery(operationalContextQueryOptions());
	const organizationId = context.data?.organization.id;
	const checks = useQuery({
		...behaviorChecksQueryOptions(organizationId ?? ""),
		enabled: Boolean(organizationId),
	});

	let body: ReactNode;
	if (context.isError || checks.isError) {
		const failed = context.isError ? context : checks;
		body = (
			<LoadError
				title="Behavior checks could not be loaded"
				error={failed.error}
				onRetry={() => void failed.refetch()}
				retrying={failed.isFetching}
			/>
		);
	} else if (!organizationId || checks.isPending) {
		body = (
			<div role="status" aria-label="Loading behavior checks">
				<ListSkeleton rows={2} />
			</div>
		);
	} else {
		const own = checks.data.filter((check) => check.tediId === tediId);
		body =
			own.length === 0 ? (
				<Empty appearance="quiet">
					<EmptyHeader>
						<EmptyMedia variant="icon">
							<ListChecks size={20} />
						</EmptyMedia>
						<EmptyTitle>No behavior checks</EmptyTitle>
						<EmptyDescription>
							No behavior checks are defined for this tedi yet.
						</EmptyDescription>
					</EmptyHeader>
				</Empty>
			) : (
				<ul className="m-0 grid list-none gap-2 p-0">
					{own.map((check) => (
						<BehaviorCheck
							key={check.id}
							check={check}
							organizationId={organizationId}
						/>
					))}
				</ul>
			);
	}

	return (
		<PageSection>
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>Behavior checks</SectionTitle>
					<SectionDescription>
						Test cases that check how this tedi responds, with the result of
						their recent runs.
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			{body}
		</PageSection>
	);
}

function BehaviorCheck({
	check,
	organizationId,
}: {
	check: Definition;
	organizationId: string;
}) {
	const runs = useQuery(
		behaviorCheckRunsQueryOptions(organizationId, check.id),
	);
	let list: ReactNode;
	if (runs.isPending) {
		list = (
			<div role="status" aria-label={`Loading runs of ${check.name}`}>
				<ListSkeleton rows={1} />
			</div>
		);
	} else if (runs.isError) {
		list = (
			<LoadError
				title="Runs could not be loaded"
				error={runs.error}
				onRetry={() => void runs.refetch()}
				retrying={runs.isFetching}
			/>
		);
	} else if (runs.data.length === 0) {
		list = (
			<Text as="p" role="label" tone="secondary" className="m-0">
				Not run yet.
			</Text>
		);
	} else {
		list = (
			<ul className="m-0 grid list-none gap-1.5 p-0">
				{runs.data.map((run) => (
					<RunRow key={run.id} run={run} organizationId={organizationId} />
				))}
			</ul>
		);
	}
	return (
		<Surface
			data-behavior-check={check.id}
			className="grid min-w-0 gap-2 px-3 py-2"
			render={<li />}
		>
			<div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
				<Text as="span" role="body" tone="strong" weight="medium">
					{check.name}
				</Text>
				<Text as="span" role="label" tone="secondary">
					Revision {check.latestRevision}
				</Text>
			</div>
			{list}
		</Surface>
	);
}

function RunRow({ run, organizationId }: { run: Run; organizationId: string }) {
	const [open, setOpen] = useState(false);
	const status = STATUS[run.status];
	return (
		<li data-behavior-run={run.id} className="grid min-w-0 gap-1">
			<div className="flex min-w-0 flex-wrap items-center gap-2">
				<Badge variant={status.variant}>{status.label}</Badge>
				{resultLabel(run.passed)}
				<Text as="span" role="label" tone="secondary">
					<time dateTime={run.updatedAt} title={absoluteTime(run.updatedAt)}>
						{relativeTime(run.updatedAt)}
					</time>
				</Text>
				<Button
					size="sm"
					variant="ghost"
					className="ml-auto"
					aria-expanded={open}
					onClick={() => setOpen((value) => !value)}
				>
					{open ? "Hide details" : "Details"}
				</Button>
			</div>
			{run.lastAdvanceError ? (
				<Text as="p" role="label" tone="secondary" className="m-0 break-words">
					Last error
					{run.lastAdvanceErrorPhase
						? ` (${run.lastAdvanceErrorPhase})`
						: ""}:{" "}
					{run.lastAdvanceError}
				</Text>
			) : null}
			{open ? (
				<RunDetail runId={run.id} organizationId={organizationId} />
			) : null}
		</li>
	);
}

function RunDetail({
	runId,
	organizationId,
}: {
	runId: string;
	organizationId: string;
}) {
	const detail = useQuery(behaviorCheckRunQueryOptions(organizationId, runId));
	if (detail.isPending)
		return (
			<div role="status" aria-label="Loading run details">
				<ListSkeleton rows={1} />
			</div>
		);
	if (detail.isError)
		return (
			<LoadError
				title="Run details could not be loaded"
				error={detail.error}
				onRetry={() => void detail.refetch()}
				retrying={detail.isFetching}
			/>
		);
	const { caseRuns, assertionResults } = detail.data;
	if (caseRuns.length === 0)
		return (
			<Text as="p" role="label" tone="secondary" className="m-0">
				No cases have started yet.
			</Text>
		);
	return (
		<ul className="m-0 grid list-none gap-1 border-s border-kumo-line ps-3">
			{caseRuns.map((caseRun) => {
				const assertions = assertionResults.filter(
					(result) => result.caseRunId === caseRun.id,
				);
				return (
					<li key={caseRun.id} className="grid min-w-0 gap-0.5">
						<Text as="span" role="label" tone="strong">
							Case {caseRun.caseId}: {caseRun.disposition ?? caseRun.status}
							{caseRun.selectedRoute ? ` · route ${caseRun.selectedRoute}` : ""}
						</Text>
						{caseRun.error ? (
							<Text as="span" role="label" tone="secondary">
								{caseRun.error}
							</Text>
						) : null}
						{assertions.map((result) => (
							<Text key={result.id} as="span" role="label" tone="secondary">
								{result.passed ? "Passed" : "Failed"} {result.type}:{" "}
								{result.detail}
							</Text>
						))}
					</li>
				);
			})}
		</ul>
	);
}
