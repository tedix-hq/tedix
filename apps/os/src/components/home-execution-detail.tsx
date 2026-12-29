import { CaretRight, TreeStructure } from "@phosphor-icons/react";
import type { HomeChildRunEvidence } from "@tedix/api-contract/schemas/kernel-child-runs";
import type { HomeRunTrace } from "@tedix/api-contract/schemas/kernel-run-trace";
import type { HomeRunDetail } from "@tedix/api-contract/schemas/kernel-runs";
import { parseModelRef } from "@tedix/api-contract/schemas/model-catalog";
import type { ModelCatalogModel } from "@tedix/api-contract/schemas/model-catalog-projection";
import type { RuntimeStreamEvent } from "@tedix/api-contract/schemas/runtime-submissions";
import { asRecord } from "@tedix/api-contract/utils/is-record";
import { Fragment, useState } from "react";
import { delegationFromRun } from "@/components/chat-delegation-data";
import { delegationOutcomeDetail } from "@/components/delegation-status";
import { DetailUnavailable } from "@/components/detail-unavailable";
import { DelegationEvidence } from "@/components/home-execution-delegation-evidence";
import { runBranch, safeText } from "@/components/home-execution-detail-data";
import {
	CopyableId,
	Disclosure,
	EvidenceRow,
} from "@/components/home-execution-evidence";
import {
	executionTitle,
	HomeExecutionFrame,
	UNNAMED_TEDI,
} from "@/components/home-execution-frame";
import { HomeToolResult } from "@/components/home-tool-result";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Link } from "@/components/kumo/link";
import {
	Collection,
	Page,
	PageSection,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import {
	CopyableId as FactId,
	DetailFact,
	DetailFacts,
} from "@/components/kumo/page-shell";
import { KumoTabs } from "@/components/kumo/tabs";
import { Text } from "@/components/kumo/text";
import { LoadingArea } from "@/components/loading-area";
import {
	elapsedSince,
	isActiveRunStatus,
	runEventLabel,
	traceSummary,
} from "@/lib/execution-detail-copy";
import {
	formatUsd,
	sentenceCase,
	useOsFormattingPreferences,
} from "@/lib/format";
import {
	absoluteTime,
	formatDurationBetween,
	formatDurationMs,
} from "@/lib/time";
import { useCreditShare } from "@/lib/use-credit-share";
import { useNow } from "@/lib/use-now";

function statusVariant(status: string) {
	if (["completed", "healthy", "verified", "passed"].includes(status))
		return "success" as const;
	if (["failed", "unhealthy", "rejected"].includes(status))
		return "error" as const;
	if (["running", "queued", "streaming"].includes(status))
		return "info" as const;
	if (
		["partial", "degraded", "requires_approval", "unverified"].includes(status)
	)
		return "warning" as const;
	return "secondary" as const;
}

function runTime(run: HomeRunDetail, trace: HomeRunTrace, now: number): string {
	if (isActiveRunStatus(run.status)) {
		const elapsed = elapsedSince(run.startedAt ?? run.createdAt, now);
		return elapsed == null
			? "Running"
			: `Running for ${formatDurationMs(Math.floor(elapsed / 1_000) * 1_000)}`;
	}
	return (
		formatDurationMs(trace.latency.parentElapsedMs) ??
		formatDurationBetween(run.startedAt ?? run.createdAt, run.completedAt) ??
		"Not recorded"
	);
}

type ExecutionTab = "overview" | "how" | "events";

export function HomeExecutionDetailView({
	run,
	trace,
	model,
	branchId,
	onSelectBranch,
	evidence,
	evidenceError,
	tediNames = {},
	embedded = false,
	events,
	eventsError,
}: {
	run: HomeRunDetail;
	trace: HomeRunTrace;
	model?: Pick<ModelCatalogModel, "label" | "modelId" | "presentation">;
	branchId?: string;
	/** Select a delegation in place; without it, rows link to the chat URL. */
	onSelectBranch?: (childRunId: string) => void;
	evidence?: HomeChildRunEvidence;
	evidenceError?: unknown;
	tediNames?: Record<string, string>;
	embedded?: boolean;
	events?: RuntimeStreamEvent[];
	eventsError?: unknown;
}) {
	useOsFormattingPreferences();
	const [tab, setTab] = useState<ExecutionTab>("overview");
	const now = useNow(isActiveRunStatus(run.status));
	// Outside Billing › Usage a charge is a share of this month's credits.
	const chargeShare = useCreditShare(run.settledCharge?.credits);
	const selectedBranch = branchId
		? (trace.branches.find((branch) => branch.childRunId === branchId) ??
			runBranch(run, branchId))
		: undefined;
	const metadata = asRecord(run.metadata);
	const wakeNotification = asRecord(
		asRecord(metadata?.pushRecipient)?.notification,
	);
	const modelRef = safeText(metadata?.modelRef);
	const modelId =
		model?.modelId ??
		(modelRef && parseModelRef(modelRef)?.modelId) ??
		modelRef;
	const route = asRecord(metadata?.kernelRoute);
	const routeReason = safeText(route?.rationale)?.replace(
		" [kernel guard: removed an undispatched delegation promise]",
		"",
	);
	const delegation = asRecord(metadata?.homeDelegation);
	const workOrder = asRecord(delegation?.workOrder);
	const proof = asRecord(metadata?.delegationProof);
	const nameOfTedi = (tediId: string) => tediNames[tediId] ?? UNNAMED_TEDI;
	const nameOfBranch = (childRunId: string) => {
		const branch = trace.branches.find(
			(candidate) => candidate.childRunId === childRunId,
		);
		return branch ? nameOfTedi(branch.delegatedTediId) : "The agent";
	};
	const selectedTedi = selectedBranch
		? nameOfTedi(selectedBranch.delegatedTediId)
		: null;
	const summary = traceSummary(trace, run.status, nameOfBranch);
	const workItemId = safeText(metadata?.workItemId);
	const delegatedWork = delegationFromRun(run);
	const openDetail = delegatedWork && delegationOutcomeDetail(delegatedWork);

	const toolNames = [
		...new Set(
			[
				safeText(asRecord(metadata?.kernelEvidence)?.toolName),
				...(events ?? [])
					.filter((event) => event.kind.startsWith("tool."))
					.flatMap((event) => {
						const payload = asRecord(event.payload);
						const name = safeText(payload?.name) ?? safeText(payload?.toolName);
						return name ? [name] : [];
					}),
			].filter(Boolean),
		),
	];
	const personalReads = [
		...new Set(
			(events ?? []).flatMap((event) => {
				const read = asRecord(asRecord(event.payload)?.personalAccountRead);
				const notice = safeText(read?.notice);
				return event.kind === "context.injected" && notice ? [notice] : [];
			}),
		),
	];
	const recalledFactIds = [
		...new Set(
			(events ?? []).flatMap((event) => {
				const payload = asRecord(event.payload);
				return event.kind === "context.injected" &&
					payload?.source === "memory-recall" &&
					Array.isArray(payload.factIds)
					? payload.factIds.filter(
							(id): id is string => typeof id === "string" && id !== "",
						)
					: [];
			}),
		),
	];
	const workers = [
		...new Set(
			trace.branches.map((branch) => nameOfTedi(branch.delegatedTediId)),
		),
	];
	if (!workers.length && run.delegatedTediId)
		workers.push(nameOfTedi(run.delegatedTediId));

	const personalSection = personalReads.length ? (
		<PageSection aria-label="Personal accounts used">
			{personalReads.map((notice) => (
				<Text key={notice} role="body">
					{notice}
				</Text>
			))}
		</PageSection>
	) : null;
	const memorySection = recalledFactIds.length ? (
		<PageSection aria-label="Memory used">
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>Memory used</SectionTitle>
					<SectionDescription>Memory recalled for this run.</SectionDescription>
				</SectionHeading>
				<Badge variant="secondary">{recalledFactIds.length}</Badge>
			</SectionHeader>
			<Collection aria-label="Memory facts recalled for this run">
				{recalledFactIds.map((factId) => (
					<li key={factId} className="min-w-0 px-3 py-2">
						<Link
							href={`/brain?tab=observations&detail=${encodeURIComponent(factId)}`}
							className="[overflow-wrap:anywhere]"
						>
							Memory fact {factId.slice(0, 8)}
						</Link>
					</li>
				))}
			</Collection>
		</PageSection>
	) : null;
	const summaryBody = (
		<>
			<Text role="body" className="[overflow-wrap:anywhere]">
				{safeText(workOrder?.objective) ??
					routeReason ??
					`This response ${run.status === "running" ? "is in progress" : run.status === "queued" ? "is waiting to start" : sentenceCase(run.status).toLowerCase()}.`}
			</Text>
			{openDetail ? (
				<Text role="body" className="[overflow-wrap:anywhere]">
					{openDetail}
				</Text>
			) : null}
			{wakeNotification?.result === "accepted" && (
				<Text role="body">
					Notified{" "}
					{safeText(wakeNotification.recipientName) ?? "the last writer"}
				</Text>
			)}
		</>
	);
	const facts: { label: string; title?: string; value: React.ReactNode }[] = [
		{ label: "Tedi", value: workers.join(", ") || "Home" },
		...(modelRef
			? [
					{
						label: "Model",
						title: modelId ?? undefined,
						value: (
							<>
								{model?.presentation?.displayName ?? model?.label ?? modelRef}
								{model?.presentation?.note && (
									<Text
										as="span"
										role="caption"
										tone="secondary"
										className="block"
									>
										{model.presentation.note}
									</Text>
								)}
							</>
						),
					},
				]
			: []),
		{
			label: "Tools",
			value: (
				<>
					{toolNames.join(", ") ||
						(trace.branches.some((branch) => branch.toolEventIds.length)
							? "See the agent's tool activity"
							: events
								? "None used"
								: "Not available yet")}
					<HomeToolResult
						conversationId={run.conversationId}
						reference={metadata?.kernelToolResultReference}
					/>
				</>
			),
		},
		{ label: "Time", value: runTime(run, trace, now) },
		{
			label: "Cost",
			value: run.settledCharge
				? chargeShare
					? `${chargeShare.label} of this month's credits, charged for the agent run`
					: "Charged for the agent run"
				: run.usage?.costUsd != null
					? `${formatUsd(run.usage.costUsd)} (Home only)`
					: isActiveRunStatus(run.status)
						? "Counted when it finishes"
						: "Not recorded",
		},
	];
	const howItRan = (
		<div className="space-y-6">
			{branchId && !selectedBranch ? (
				<Alert variant="warning">
					<AlertTitle>Agent run not found</AlertTitle>
					<AlertDescription>
						The link points to an agent run outside this response.
					</AlertDescription>
				</Alert>
			) : null}

			<PageSection>
				<SectionHeader>
					<SectionHeading>
						<SectionTitle>What Home did</SectionTitle>
						<SectionDescription>
							How Home handled this request.
						</SectionDescription>
					</SectionHeading>
				</SectionHeader>
				<Collection aria-label="Home activity summary">
					<EvidenceRow title="Home run">
						<CopyableId value={run.id} />
					</EvidenceRow>
					{route ? (
						<EvidenceRow
							title={`Route: ${sentenceCase(safeText(route.routeKind) ?? "unknown")}`}
							detail={routeReason}
						/>
					) : null}
					{workOrder ? (
						<EvidenceRow
							title={safeText(workOrder.objective) ?? "Task for another agent"}
							detail={safeText(workOrder.outputContract)}
						/>
					) : null}
					{workItemId ? (
						<EvidenceRow title="Task">
							<CopyableId value={workItemId} />
						</EvidenceRow>
					) : null}
					<EvidenceRow title={summary.title} tone={summary.tone}>
						{summary.notes.length ? (
							<ul className="grid gap-0.5">
								{summary.notes.map((note) => (
									<Text
										key={note}
										as="li"
										role="label"
										tone="secondary"
										className="[overflow-wrap:anywhere]"
									>
										{note}
									</Text>
								))}
							</ul>
						) : null}
					</EvidenceRow>
					{proof && safeText(proof.verdict) ? (
						<EvidenceRow
							title={`Record status: ${sentenceCase(safeText(proof.verdict)!)}`}
							detail={safeText(proof.note)}
						/>
					) : null}
				</Collection>
			</PageSection>

			{trace.branches.length ? (
				<PageSection>
					<SectionHeader>
						<SectionHeading>
							<SectionTitle>Work handed to other agents</SectionTitle>
							<SectionDescription>
								Select a run to see its answer, tools and saved results.
							</SectionDescription>
						</SectionHeading>
					</SectionHeader>
					<Collection aria-label="Work handed to other agents">
						{trace.branches.map((branch) => {
							const selected = branch.childRunId === branchId;
							const label = selected ? "Showing" : "Show details";
							return (
								<li
									key={branch.childRunId}
									className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2 px-3 py-2"
								>
									<TreeStructure size={18} className="shrink-0" />
									<span className="flex min-w-0 flex-1 basis-40 flex-col">
										<Text as="strong" weight="medium">
											{nameOfTedi(branch.delegatedTediId)}
										</Text>
										<Text as="span" role="label" tone="secondary">
											{branch.eventIds.length} step
											{branch.eventIds.length === 1 ? "" : "s"} ·{" "}
											{branch.artifactIds.length} artifact
											{branch.artifactIds.length === 1 ? "" : "s"}
										</Text>
									</span>
									<Badge variant={statusVariant(branch.status)}>
										{sentenceCase(branch.status)}
									</Badge>
									{branch.workItemId ? (
										<Link
											href={`/work/items/${branch.workItemId}`}
											className="type-tedix-control"
										>
											Task
										</Link>
									) : null}
									{onSelectBranch ? (
										<Button
											type="button"
											variant="ghost"
											size="sm"
											aria-pressed={selected}
											disabled={selected}
											onClick={() => onSelectBranch(branch.childRunId)}
										>
											{label}
										</Button>
									) : (
										<Link
											href={`/work/executions/${run.id}?branch=${branch.childRunId}`}
											aria-current={selected ? "true" : undefined}
											className="inline-flex items-center gap-1 type-tedix-control"
										>
											{label} <CaretRight size={12} aria-hidden />
										</Link>
									)}
								</li>
							);
						})}
					</Collection>
				</PageSection>
			) : null}

			{selectedBranch && evidence ? (
				<DelegationEvidence
					run={run}
					now={now}
					evidence={evidence}
					tediName={selectedTedi ?? UNNAMED_TEDI}
				/>
			) : null}
			{selectedBranch && evidenceError ? (
				<DetailUnavailable
					resource="Agent activity record"
					error={evidenceError}
				/>
			) : null}
			{selectedBranch && !evidence && !evidenceError ? (
				<LoadingArea label="Loading agent activity" />
			) : null}
		</div>
	);
	const eventsLabel = `Events${events ? ` (${events.length}${events.length === 100 ? "+" : ""})` : ""}`;
	const eventsContent = (
		<>
			{eventsError ? (
				<DetailUnavailable resource="Run events" error={eventsError} />
			) : !events ? (
				<LoadingArea className="h-20" label="Loading run events" />
			) : null}
			{events?.length === 100 ? (
				<Text role="label" tone="secondary">
					Showing the first 100 recorded events.
				</Text>
			) : null}
			<Collection aria-label="Run events">
				{(events ?? []).map((event) => (
					<EvidenceRow
						key={event.id}
						title={runEventLabel(event.kind)}
						detail={absoluteTime(event.createdAt)}
					/>
				))}
			</Collection>
		</>
	);

	if (embedded) {
		return (
			<Page width="full" className="flex-none gap-6 pt-0">
				{personalSection}
				{memorySection}
				<PageSection aria-label="Response summary">
					{summaryBody}
					<dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 type-tedix-body [&>dd]:min-w-0 [&>dd]:[overflow-wrap:anywhere]">
						{facts.map((fact) => (
							<Fragment key={fact.label}>
								<dt className="text-kumo-subtle">{fact.label}</dt>
								<dd title={fact.title}>{fact.value}</dd>
							</Fragment>
						))}
					</dl>
				</PageSection>
				<Disclosure label="How it ran" defaultOpen={Boolean(branchId)}>
					{howItRan}
				</Disclosure>
				<Disclosure label={eventsLabel}>{eventsContent}</Disclosure>
			</Page>
		);
	}

	return (
		<HomeExecutionFrame
			run={run}
			title={executionTitle(branchId, selectedTedi)}
			tabs={
				<KumoTabs
					aria-label="Run sections"
					variant="underline"
					value={tab}
					onValueChange={(value) => setTab(value as ExecutionTab)}
					tabs={[
						{ value: "overview", label: "Overview" },
						{ value: "how", label: "How it ran" },
						{ value: "events", label: eventsLabel },
					]}
				/>
			}
			summary={
				<DetailFacts>
					<DetailFact label="Home run">
						<FactId value={run.id} label="run ID" />
					</DetailFact>
					{workItemId ? (
						<DetailFact label="Task">
							<Link href={`/work/items/${workItemId}`}>Open task</Link>
						</DetailFact>
					) : null}
					{facts.map((fact) => (
						<DetailFact key={fact.label} label={fact.label}>
							<span title={fact.title}>{fact.value}</span>
						</DetailFact>
					))}
				</DetailFacts>
			}
		>
			{tab === "overview" ? (
				<>
					{personalSection}
					{memorySection}
					<PageSection aria-label="Response summary">{summaryBody}</PageSection>
				</>
			) : tab === "how" ? (
				howItRan
			) : (
				<PageSection aria-label="Events">{eventsContent}</PageSection>
			)}
		</HomeExecutionFrame>
	);
}
