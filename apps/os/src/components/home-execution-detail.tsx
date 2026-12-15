import { LoadingArea } from "@/components/loading-area";
import {
	Collapsible,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
} from "@/components/kumo/collapsible";
import type { RuntimeStreamEvent } from "@tedix/api-contract/schemas/runtime-submissions";
import {
	CaretRight,
	CheckCircle,
	Clock,
	TreeStructure,
	Warning,
} from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import { Fragment, useEffect, useState } from "react";
import type {
	HomeChildRunEvidence,
	HomeRun,
	HomeRunTrace,
} from "@tedix/api-contract/schemas/kernel-runtime";
import { parseModelRef } from "@tedix/api-contract/schemas/model-catalog";
import type { ModelCatalogModel } from "@tedix/api-contract/schemas/model-catalog-projection";
import { compactPreview } from "@/components/chat-tool-call-card";
import { RunStatusChip } from "@/components/chat-cards";
import { ChatMarkdown } from "@/components/chat-markdown";
import { DetailUnavailable } from "@/components/detail-unavailable";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { ClipboardText } from "@/components/kumo/clipboard-text";
import { CodeBlock } from "@/components/kumo/code";
import { Loader } from "@/components/kumo/loader";
import {
	DropdownMenuItem,
	DropdownMenuLinkItem,
} from "@/components/kumo/dropdown-menu";
import {
	CopyableId as FactId,
	DetailFact,
	DetailFacts,
	DetailLayout,
} from "@/components/kumo/page-shell";
import { Skeleton } from "@/components/kumo/skeleton";
import { KumoTabs } from "@/components/kumo/tabs";
import { toast } from "@/components/kumo/toast";
import { copyText } from "@/hooks/use-copy-text";
import { Link } from "@/components/kumo/link";
import { HomeToolResult } from "@/components/home-tool-result";
import {
	Collection,
	Page,
	PageBack,
	PageSection,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import {
	delegatedResult,
	runEventLabel,
	elapsedSince,
	isActiveRunStatus,
	traceSummary,
} from "@/lib/execution-detail-copy";
import {
	sentenceCase,
	formatCount,
	formatUsd,
	useOsFormattingPreferences,
} from "@/lib/format";
import {
	homeChildRunEvidenceQueryOptions,
	homeRunQueryOptions,
	homeRunTraceQueryOptions,
} from "@/lib/query-options/home";
import { modelCatalogQueryOptions } from "@/lib/query-options/tedis";
import { osQuery } from "@/lib/os-query-options";
import {
	absoluteTime,
	formatDurationBetween,
	formatDurationMs,
} from "@/lib/time";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";
import { ArtifactReleaseReview } from "@/components/artifact-release-review";
import { useTediNames } from "@/lib/use-tedi-names";
import { useNow } from "@/lib/use-now";
import {
	DELEGATION_IDLE_NOTICE_AFTER_MS,
	delegationLiveState,
	shortAge,
} from "@/lib/delegation-activity";
import { useCreditShare } from "@/lib/use-credit-share";
import { asRecord } from "@tedix/api-contract/utils/is-record";

const UNNAMED_TEDI = "Tedi";

function safeText(value: unknown): string | null {
	return typeof value === "string" && value.trim()
		? sanitizeUntrustedText(value.trim())
		: null;
}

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

export function executionTitle(branchId?: string): string {
	return branchId ? "Agent run" : "Home run";
}

function runTime(run: HomeRun, trace: HomeRunTrace, now: number): string {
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

const ROW_ICONS = {
	complete: (
		<CheckCircle className="mt-0.5 shrink-0 text-kumo-success" size={17} />
	),
	pending: <Clock className="mt-0.5 shrink-0 text-kumo-subtle" size={17} />,
	warning: <Warning className="mt-0.5 shrink-0 text-kumo-warning" size={17} />,
} as const;

function EvidenceRow({
	title,
	detail,
	tone = "complete",
	children,
}: {
	title: string;
	detail?: string | null;
	tone?: keyof typeof ROW_ICONS;
	children?: React.ReactNode;
}) {
	return (
		<li className="flex min-w-0 items-start gap-3 px-3 py-2">
			{ROW_ICONS[tone]}
			<span className="flex min-w-0 flex-1 flex-col gap-0.5">
				<Text
					as="strong"
					role="body"
					weight="medium"
					className="[overflow-wrap:anywhere]"
				>
					{title}
				</Text>
				{detail ? (
					<Text
						as="span"
						role="label"
						tone="secondary"
						className="[overflow-wrap:anywhere]"
					>
						{detail}
					</Text>
				) : null}
				{children}
			</span>
		</li>
	);
}

/** A long identifier: truncated to the row, copyable in full. */
function CopyableId({ value }: { value: string }) {
	return (
		<ClipboardText
			size="sm"
			text={value}
			textToCopy={value}
			className="mt-1 max-w-full"
		/>
	);
}

function Disclosure({
	label,
	defaultOpen,
	children,
}: {
	label: string;
	defaultOpen?: boolean;
	children: React.ReactNode;
}) {
	return (
		<Collapsible defaultOpen={defaultOpen}>
			<CollapsibleDefaultTrigger className="group/disclosure">
				{label}
			</CollapsibleDefaultTrigger>
			<CollapsibleDefaultContent className="min-w-0 pt-3">
				{children}
			</CollapsibleDefaultContent>
		</Collapsible>
	);
}

function DelegatedResultView({
	evidence,
	tediName,
}: {
	evidence: Pick<HomeChildRunEvidence, "status" | "preview">;
	tediName: string;
}) {
	const result = delegatedResult(evidence.status, evidence.preview, tediName);
	if (result.kind === "working")
		return (
			<Text
				as="p"
				role="body"
				tone="secondary"
				className="flex items-center gap-2"
			>
				<Loader size={14} aria-hidden />
				{result.message}
			</Text>
		);
	if (result.kind === "empty")
		return (
			<Text role="body" tone="secondary">
				{result.message}
			</Text>
		);
	if (result.kind === "text") return <ChatMarkdown content={result.markdown} />;
	return (
		<div className="grid min-w-0 gap-3">
			<Text role="body" tone="secondary">
				{result.message}
				{result.truncatedChars != null
					? ` Only the first part of its ${formatCount(result.truncatedChars)} characters was kept.`
					: ""}
			</Text>
			<Disclosure label="Show raw">
				<CodeBlock
					lang="json"
					showCopyButton
					code={sanitizeUntrustedText(result.raw)}
					className="max-h-96 min-w-0 max-w-full overflow-auto [&_code]:!whitespace-pre-wrap [&_pre]:!whitespace-pre-wrap [&_pre]:[overflow-wrap:anywhere]"
				/>
			</Disclosure>
		</div>
	);
}

function DelegationEvidence({
	run,
	now,
	evidence,
	tediName,
}: {
	run: HomeRun;
	now: number;
	evidence: HomeChildRunEvidence;
	tediName: string;
}) {
	useOsFormattingPreferences();
	// The read returns newest first; people read activity oldest first.
	const events = [...evidence.events].sort(
		(a, b) => (Date.parse(a.createdAt) || 0) - (Date.parse(b.createdAt) || 0),
	);
	const toolEvents = events.filter((event) => event.kind.startsWith("tool."));
	const live = delegationLiveState({
		run,
		events,
		latestEventAt: evidence.latestEventAt,
		now,
	});
	const active = isActiveRunStatus(run.status);
	return (
		<>
			{active ? (
				<PageSection aria-label={`${tediName}'s progress`}>
					<SectionHeader>
						<SectionHeading>
							<SectionTitle>Progress</SectionTitle>
							<SectionDescription>
								What {tediName} is doing right now.
							</SectionDescription>
						</SectionHeading>
					</SectionHeader>
					<div className="grid min-w-0 gap-2" data-slot="delegation-progress">
						<Text role="body" className="[overflow-wrap:anywhere]">
							{live.currentStep ?? "Starting…"}
						</Text>
						<Text
							role="label"
							tone={live.phase === "stalled" ? "warning" : "secondary"}
							className="tabular-nums"
						>
							{[
								live.elapsedMs != null
									? `running ${formatDurationMs(Math.floor(live.elapsedMs / 1_000) * 1_000)}`
									: null,
								live.idleMs != null
									? live.phase === "stalled"
										? `no activity for ${shortAge(live.idleMs)}, it may be stuck`
										: live.idleMs >= DELEGATION_IDLE_NOTICE_AFTER_MS
											? `last activity ${shortAge(live.idleMs)} ago`
											: null
									: null,
							]
								.filter(Boolean)
								.join(" · ")}
						</Text>
					</div>
				</PageSection>
			) : null}

			<PageSection>
				<SectionHeader>
					<SectionHeading>
						<SectionTitle>{tediName}'s answer</SectionTitle>
						<SectionDescription>
							What {tediName} sent back to Home.
						</SectionDescription>
					</SectionHeading>
				</SectionHeader>
				<DelegatedResultView evidence={evidence} tediName={tediName} />
			</PageSection>

			<PageSection>
				<SectionHeader>
					<SectionHeading>
						<SectionTitle>Tool activity</SectionTitle>
						<SectionDescription>
							Tools {tediName} used, in order.
						</SectionDescription>
					</SectionHeading>
					<Badge variant="secondary">{toolEvents.length}</Badge>
				</SectionHeader>
				{toolEvents.length ? (
					<Collection aria-label="Tool activity">
						{toolEvents.map((event) => {
							const payload = asRecord(event.payload);
							const name = safeText(payload?.name) ?? "Tool action";
							const detail = compactPreview(
								payload?.error ?? payload?.result ?? payload?.args,
							);
							return (
								<EvidenceRow
									key={event.id}
									title={`${name} · ${sentenceCase(event.kind.replace("tool.", ""))}`}
									detail={detail ?? absoluteTime(event.createdAt)}
								/>
							);
						})}
					</Collection>
				) : (
					<Text role="body" tone="secondary">
						No tools used yet.
					</Text>
				)}
			</PageSection>

			<PageSection>
				<SectionHeader>
					<SectionHeading>
						<SectionTitle>{tediName}'s events</SectionTitle>
						<SectionDescription>
							Everything {tediName} recorded, oldest first.
						</SectionDescription>
					</SectionHeading>
					<Badge variant="secondary">{events.length}</Badge>
				</SectionHeader>
				{events.length ? (
					<Collection aria-label="Agent events">
						{events.map((event) => (
							<EvidenceRow
								key={event.id}
								title={runEventLabel(event.kind)}
								detail={absoluteTime(event.createdAt)}
								tone={event.kind.endsWith(".failed") ? "warning" : "complete"}
							/>
						))}
					</Collection>
				) : (
					<Text role="body" tone="secondary">
						Nothing recorded yet.
					</Text>
				)}
			</PageSection>

			<PageSection>
				<SectionHeader>
					<SectionHeading>
						<SectionTitle>Artifacts</SectionTitle>
						<SectionDescription>
							Files and documents {tediName} saved.
						</SectionDescription>
					</SectionHeading>
					<Badge variant="secondary">{evidence.artifacts.length}</Badge>
				</SectionHeader>
				{evidence.artifacts.length ? (
					<Collection aria-label="Saved files and documents">
						{evidence.artifacts.map((artifact) => (
							<EvidenceRow
								key={artifact.id}
								title={sanitizeUntrustedText(artifact.name)}
								detail={[artifact.kind, artifact.mimeType, artifact.uri]
									.filter(Boolean)
									.join(" · ")}
							>
								{artifact.accessClassification === "runtime_private" ? (
									<ArtifactReleaseReview
										tediId={evidence.delegatedTediId}
										artifactId={artifact.id}
									/>
								) : null}
							</EvidenceRow>
						))}
					</Collection>
				) : (
					<Text role="body" tone="secondary">
						No artifacts saved.
					</Text>
				)}
			</PageSection>
		</>
	);
}

/**
 * A running delegation can be missing from the trace until its first durable
 * event lands; the run row itself still names the branch, so the drawer can
 * show its live activity instead of "not found".
 */
function runBranch(
	run: HomeRun,
	branchId: string,
): { childRunId: string; delegatedTediId: string } | undefined {
	return run.childRunId === branchId && run.delegatedTediId
		? { childRunId: branchId, delegatedTediId: run.delegatedTediId }
		: undefined;
}

type ExecutionTab = "overview" | "how" | "events";

/** The route's pending state: the page's header as a skeleton, never a spinner. */
export function HomeExecutionPending() {
	return (
		<DetailLayout
			width="lg"
			back={<PageBack render={<Link href="/chat" />}>Chat</PageBack>}
			isPending
		/>
	);
}

/** The run's page: back link, heading with status and facts, and a '⋯' menu. */
function HomeExecutionFrame({
	run,
	title,
	tabs,
	summary,
	children,
}: {
	run: HomeRun;
	title: string;
	tabs?: React.ReactNode;
	summary?: React.ReactNode;
	children?: React.ReactNode;
}) {
	useOsFormattingPreferences();
	const chargeShare = useCreditShare(run.settledCharge?.credits);
	const workItemId = safeText(asRecord(run.metadata)?.workItemId);
	return (
		<DetailLayout
			width="lg"
			back={
				<PageBack
					render={<Link href={`/chat?conversation=${run.conversationId}`} />}
				>
					Conversation
				</PageBack>
			}
			title={title}
			status={<RunStatusChip status={run.status} />}
			meta={
				<>
					<li>
						Started{" "}
						<strong>
							{run.startedAt ? absoluteTime(run.startedAt) : "not recorded"}
						</strong>
					</li>
					{run.completedAt ? (
						<li>
							Finished <strong>{absoluteTime(run.completedAt)}</strong>
						</li>
					) : null}
					{chargeShare ? (
						<li>
							Agent used{" "}
							<strong>{chargeShare.label} of this month&apos;s credits</strong>
						</li>
					) : null}
					{run.usage?.costUsd != null ? (
						<li>
							Home cost <strong>{formatUsd(run.usage.costUsd)}</strong>
						</li>
					) : null}
				</>
			}
			menuLabel="More run actions"
			menu={
				<>
					<DropdownMenuLinkItem
						render={<Link href={`/chat?conversation=${run.conversationId}`} />}
					>
						Open conversation
					</DropdownMenuLinkItem>
					{workItemId ? (
						<DropdownMenuLinkItem
							render={<Link href={`/work/items/${workItemId}`} />}
						>
							Open Work Item
						</DropdownMenuLinkItem>
					) : null}
					<DropdownMenuItem
						onClick={() =>
							void copyText(run.id).then((copied) =>
								copied
									? toast.success("Run ID copied")
									: toast.warning("Copy it by hand; the clipboard is blocked"),
							)
						}
					>
						Copy run ID
					</DropdownMenuItem>
				</>
			}
			tabs={tabs}
			summary={summary}
			summaryLabel="Run summary"
		>
			{children}
		</DetailLayout>
	);
}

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
	run: HomeRun;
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
						<EvidenceRow title="Work Item">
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
								Select one to see its answer, tools, and artifacts.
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
											className="text-sm"
										>
											Work Item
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
											className="inline-flex items-center gap-1 text-sm"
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
			<Page width="lg" className="flex-none gap-6 pt-0">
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
			title={selectedTedi ? `Run by ${selectedTedi}` : executionTitle(branchId)}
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
						<DetailFact label="Work Item">
							<Link href={`/work/items/${workItemId}`}>Open Work Item</Link>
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

export function HomeExecutionDetailPage({
	runId,
	branchId,
	embedded = false,
}: {
	runId: string;
	branchId?: string;
	embedded?: boolean;
}) {
	// Branch ids are not always URL-safe UUIDs, so selection lives here; the URL
	// only seeds it.
	const [selectedBranchId, setSelectedBranchId] = useState(branchId);
	useEffect(() => setSelectedBranchId(branchId), [branchId, runId]);
	const runQuery = useQuery({
		...homeRunQueryOptions(runId),
		refetchInterval: (query) => {
			const run = query.state.data?.run;
			if (!run) return false;
			if (run.status === "queued" || run.status === "running") return 5_000;
			// Push delivery can finish after the run becomes visible as completed.
			const pushRecipient = asRecord(asRecord(run.metadata)?.pushRecipient);
			return run.status === "completed" &&
				run.completedAt &&
				Date.now() - Date.parse(run.completedAt) < 60_000 &&
				pushRecipient?.platformWake === true &&
				!pushRecipient.notification
				? 5_000
				: false;
		},
	});
	const modelRef = safeText(asRecord(runQuery.data?.run.metadata)?.modelRef);
	const modelCatalog = useQuery({
		...modelCatalogQueryOptions(),
		enabled: Boolean(modelRef),
		staleTime: 60_000,
	});
	const traceQuery = useQuery({
		...homeRunTraceQueryOptions(runId),
		refetchInterval:
			runQuery.data?.run.status &&
			["queued", "running"].includes(runQuery.data.run.status)
				? 5_000
				: false,
	});
	const eventsQuery = useQuery({
		...osQuery.kernelRuntime.readRunEvents.queryOptions({
			input: { runId, limit: 100 },
		}),
		refetchInterval:
			runQuery.data?.run.status &&
			["queued", "running"].includes(runQuery.data.run.status)
				? 5_000
				: false,
	});
	const names = useTediNames();
	// A run that delegated opens on its delegation: that is where the work is.
	const shownBranchId =
		selectedBranchId ?? runQuery.data?.run.childRunId ?? undefined;
	const branch = shownBranchId
		? (traceQuery.data?.trace.branches.find(
				(candidate) => candidate.childRunId === shownBranchId,
			) ??
			(runQuery.data ? runBranch(runQuery.data.run, shownBranchId) : undefined))
		: undefined;
	const evidenceQuery = useQuery({
		...homeChildRunEvidenceQueryOptions(
			branch?.delegatedTediId ?? "",
			branch?.childRunId ?? "",
		),
		enabled: Boolean(branch),
		refetchInterval: (query) =>
			query.state.data?.evidence &&
			isActiveRunStatus(query.state.data.evidence.status)
				? 5_000
				: false,
	});

	if (!embedded) {
		const run = runQuery.data?.run;
		if (!run) {
			return (
				<DetailLayout
					width="lg"
					back={<PageBack render={<Link href="/chat" />}>Chat</PageBack>}
					isPending={runQuery.isPending}
					error={
						<DetailUnavailable
							resource="Home run"
							error={runQuery.error}
							onRetry={() => runQuery.refetch()}
							retrying={runQuery.isFetching}
						/>
					}
				/>
			);
		}
		if (!traceQuery.data) {
			return (
				<HomeExecutionFrame run={run} title={executionTitle(branchId)}>
					<PageSection aria-label="Saved run">
						<ChatMarkdown
							content={
								safeText(asRecord(run.metadata)?.childRunPreview) ??
								run.progress?.detail ??
								"The saved run is available."
							}
						/>
					</PageSection>
					{traceQuery.isError ? (
						<DetailUnavailable
							resource="Activity record"
							error={traceQuery.error}
							onRetry={() => traceQuery.refetch()}
							retrying={traceQuery.isFetching}
						/>
					) : (
						<div
							aria-busy="true"
							aria-label="Loading activity record"
							className="grid gap-2"
						>
							<Skeleton className="h-5 w-48" />
							<Skeleton className="h-20 w-full" />
						</div>
					)}
				</HomeExecutionFrame>
			);
		}
	}
	if (
		runQuery.isError ||
		traceQuery.isError ||
		(runQuery.data && traceQuery.isPending)
	) {
		return (
			<Page width="lg">
				{runQuery.data ? (
					<PageSection aria-label="Saved run">
						<Text as="h2" weight="medium">
							{executionTitle(branchId)}
						</Text>
						<RunStatusChip status={runQuery.data.run.status} />
						<ChatMarkdown
							content={
								safeText(
									asRecord(runQuery.data.run.metadata)?.childRunPreview,
								) ??
								runQuery.data.run.progress?.detail ??
								(traceQuery.isError
									? "The saved run is available. Its activity record could not be loaded."
									: "The saved run is available. Its activity record is still loading.")
							}
						/>
						<Link
							href={`/chat?conversation=${runQuery.data.run.conversationId}`}
						>
							Back to conversation
						</Link>
					</PageSection>
				) : null}
				{runQuery.data && traceQuery.isPending ? (
					<LoadingArea className="h-20" label="Loading activity record" />
				) : null}
				{runQuery.isError ? (
					<div className="grid gap-2">
						<DetailUnavailable
							resource="Home run"
							error={runQuery.error}
							onRetry={() => runQuery.refetch()}
							retrying={runQuery.isFetching}
						/>
						<Button
							variant="outline"
							disabled={runQuery.isFetching}
							onClick={() => void runQuery.refetch()}
						>
							Retry loading the Home run
						</Button>
					</div>
				) : null}
				{traceQuery.isError ? (
					<div className="grid gap-2">
						<DetailUnavailable
							resource="Activity record"
							error={traceQuery.error}
							onRetry={() => traceQuery.refetch()}
							retrying={traceQuery.isFetching}
						/>
						<Button
							variant="outline"
							disabled={traceQuery.isFetching}
							onClick={() => void traceQuery.refetch()}
						>
							Retry loading activity
						</Button>
					</div>
				) : null}
			</Page>
		);
	}
	if (runQuery.isPending || traceQuery.isPending) {
		return (
			<Page width="lg">
				<LoadingArea className="h-64" label="Loading Home run" />
			</Page>
		);
	}
	if (!runQuery.data || !traceQuery.data) return null;

	return (
		<HomeExecutionDetailView
			run={runQuery.data.run}
			trace={traceQuery.data.trace}
			model={modelCatalog.data?.models.find((model) => model.ref === modelRef)}
			branchId={shownBranchId}
			onSelectBranch={setSelectedBranchId}
			evidence={evidenceQuery.data?.evidence}
			evidenceError={evidenceQuery.error}
			tediNames={names}
			embedded={embedded}
			events={eventsQuery.data?.events}
			eventsError={eventsQuery.error}
		/>
	);
}
