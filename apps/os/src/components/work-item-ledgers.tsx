import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	PROJECTION_FAILURE_FALLBACK,
	WorkReadFailure,
} from "@/components/work-surface-primitives";
import { CopyableId } from "@/components/kumo/page-shell";
import { WorkActorAvatar } from "@/components/work-actor-avatar";
import { workActorReference } from "@/lib/work-actor";
import { useQuery } from "@tanstack/react-query";
import type { ComponentProps, ReactNode } from "react";
import { WorkItemFilingUndo } from "@/components/work-item-filing-undo";
import { OS_COPY } from "@/shared/os-copy";
import { Link } from "@/components/kumo/link";
import {
	Alert,
	AlertDescription,
	AlertTitle,
	LoadError,
} from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { ClipboardText } from "@/components/kumo/clipboard-text";
import { SectionCollection } from "@/components/kumo/page";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { WorkProposalVerdictEventDetails } from "@/components/work-proposal-verdict";
import { WorkRepositoryReview } from "@/components/work-repository-review";
import { useOsFormattingPreferences, sentenceCase } from "@/lib/format";
import { workEvidencePreviewQueryOptions } from "@/lib/query-options/work";
import { absoluteTime } from "@/lib/time";
import { workPrincipalTooltip } from "@/lib/work-display";
import {
	WorkAttemptActivity,
	type WorkAttemptActivityFields,
} from "./work-item-attempts";
import type { PrincipalNames } from "./work-item-status";

type WorkAttemptLedgerRow = {
	id: string;
	runtimeState: string;
	executorType: string;
	executorId: string;
	attemptNumber: number;
} & WorkAttemptActivityFields;

/** Every run on this page of the ledger, with its raw Attempt ID behind copy. */
export function WorkRunsLedger({
	workItemId,
	attempts,
	error,
	onRetry,
	retrying,
	controls,
	principalNames,
	repositoryWorkspaceId,
	focusAttemptId,
	focusFilePath,
}: {
	workItemId: string;
	attempts: WorkAttemptLedgerRow[];
	error?: unknown;
	onRetry?: () => unknown;
	retrying?: boolean;
	controls?: ReactNode;
	principalNames?: PrincipalNames;
	repositoryWorkspaceId?: string;
	focusAttemptId?: string;
	focusFilePath?: string;
}) {
	useOsFormattingPreferences();
	return (
		<SectionCollection
			title={`All runs (${attempts.length})`}
			description="Who worked on this task and how each run ended."
			empty="No runs yet."
			footer={controls}
		>
			{error ? (
				<li>
					<WorkReadFailure
						fallback={PROJECTION_FAILURE_FALLBACK}
						title="Runs unavailable"
						error={error}
						onRetry={onRetry}
						retrying={retrying}
					/>
				</li>
			) : attempts.length ? (
				attempts.map((attempt) => (
					<li
						className="flex min-w-0 flex-wrap items-center justify-between gap-3"
						key={attempt.id}
						id={`attempt-${attempt.id}`}
					>
						<div className="grid min-w-0 gap-0.5">
							<Text weight="medium">Run {attempt.attemptNumber}</Text>
							<Text role="label" tone="secondary">
								{workPrincipalTooltip(
									attempt.executorType,
									attempt.executorId,
									principalNames,
								)}
							</Text>
							<WorkAttemptActivity attempt={attempt} />
							<CopyableId value={attempt.id} label="Attempt ID" />
						</div>
						<Badge variant="outline">
							{sentenceCase(attempt.runtimeState)}
						</Badge>
						{attempt.metadata?.repository ? (
							<WorkRepositoryReview
								workItemId={workItemId}
								attempt={attempt}
								canvasWorkspaceId={repositoryWorkspaceId}
								initialOpen={Boolean(
									focusAttemptId === attempt.id && focusFilePath,
								)}
								initialFilePath={
									focusAttemptId === attempt.id ? focusFilePath : undefined
								}
							/>
						) : null}
					</li>
				))
			) : undefined}
		</SectionCollection>
	);
}

type WorkEvidenceLedgerRow = {
	id: string;
	uri: string;
	label: string | null;
	kind: string;
	claimKey: string;
	disposition: string;
	reference?: {
		kind: string;
		status: string;
		reason?: string | null;
		bundleDigestKind?: string | null;
	};
};

/** Supporting records submitted for this Work, with their review state. */
export function WorkEvidenceLedger({
	workItemId,
	evidence,
	error,
	onRetry,
	retrying,
	controls,
}: {
	workItemId: string;
	evidence: WorkEvidenceLedgerRow[];
	error?: unknown;
	onRetry?: () => unknown;
	retrying?: boolean;
	controls?: ReactNode;
}) {
	return (
		<SectionCollection
			title={`Supporting records (${evidence.length})`}
			description="Saved records may still need to be reviewed."
			empty="No supporting records submitted yet."
			footer={controls}
		>
			{error ? (
				<li>
					<WorkReadFailure
						fallback={PROJECTION_FAILURE_FALLBACK}
						title="Supporting records unavailable"
						error={error}
						onRetry={onRetry}
						retrying={retrying}
					/>
				</li>
			) : evidence.length ? (
				evidence.map((record) => (
					<li className="grid min-w-0 gap-2" key={record.id}>
						<div className="flex min-w-0 items-center justify-between gap-3">
							<div className="min-w-0 flex-1">
								<EvidenceReference
									uri={record.uri}
									label={record.label ?? sentenceCase(record.kind)}
									compact
								/>
								<Text role="label" tone="secondary">
									{sentenceCase(record.claimKey)}
								</Text>
								<EvidenceTrustBadge
									reference={
										record.reference ?? {
											kind: "unsupported",
											status: "unavailable",
										}
									}
								/>
							</div>
							<Badge variant={evidenceDispositionVariant(record.disposition)}>
								{sentenceCase(record.disposition)}
							</Badge>
						</div>
						{record.reference ? (
							<EvidencePreview workItemId={workItemId} evidenceId={record.id} />
						) : null}
					</li>
				))
			) : undefined}
		</SectionCollection>
	);
}

type WorkEventRow = {
	payload?: Record<string, unknown>;
	id: string;
	eventType: string;
	actorType: string;
	actorId: string;
	occurredAt: string;
};

/** Lifecycle events, newest move undoable while it still applies. */
export function WorkHistory({
	events,
	filingUndoItem,
	principalNames,
}: {
	events: WorkEventRow[];
	/** Set when the viewer may undo a filing change now (owner/admin, open Work, no live run). */
	filingUndoItem?: ComponentProps<typeof WorkItemFilingUndo>["item"] & {
		projectId: string | null;
	};
	principalNames?: PrincipalNames;
}) {
	useOsFormattingPreferences();
	const eventActorName = (type: string, id: string) =>
		workPrincipalTooltip(type, id, principalNames);
	// Only the newest project move can be undone, and only while the item still
	// sits where that move put it; events arrive newest first or last, so pick by time.
	const newestMove = events
		.filter(
			(event) =>
				event.eventType === "work.specification_updated" &&
				isRecord(event.payload?.projectMove),
		)
		.sort((a, b) => b.occurredAt.localeCompare(a.occurredAt))[0];
	const move = newestMove?.payload?.projectMove as
		| { from: string | null; to: string | null }
		| undefined;
	const undoEventId =
		filingUndoItem && move && move.to === filingUndoItem.projectId
			? newestMove?.id
			: undefined;
	return (
		<SectionCollection
			title="History"
			description="Lifecycle changes recorded for this Work item."
			empty="No lifecycle events recorded."
		>
			{events.length
				? events.map((event) => (
						<li className="min-w-0" key={event.id}>
							<WorkActorAvatar
								actor={workActorReference(event.actorType, event.actorId)}
								name={eventActorName(event.actorType, event.actorId)}
							/>
							<Text weight="medium">
								{sentenceCase(event.eventType.replaceAll(".", "_"))}
							</Text>
							<WorkProposalVerdictEventDetails payload={event.payload} />
							{filingUndoItem && move && event.id === undoEventId ? (
								<WorkItemFilingUndo
									item={filingUndoItem}
									restoreProjectId={move.from}
								/>
							) : null}
							{event.payload &&
							isRecord(event.payload.priority) &&
							typeof event.payload.priority.to === "string" ? (
								<Text>
									Priority: {String(event.payload.priority.from ?? "unset")} →{" "}
									{event.payload.priority.to}
								</Text>
							) : null}
							<Text role="label" tone="secondary">
								{eventActorName(event.actorType, event.actorId)} ·{" "}
								<time
									dateTime={event.occurredAt}
									title={absoluteTime(event.occurredAt)}
								>
									{absoluteTime(event.occurredAt)}
								</time>
							</Text>
						</li>
					))
				: undefined}
		</SectionCollection>
	);
}

function evidenceTrustLabel(reference: {
	kind: string;
	status: string;
	bundleDigestKind?: string | null;
}) {
	if (reference.kind === "external_https") return "Unverified external";
	if (reference.status === "unverified_legacy") return "Unverified legacy";
	if (reference.status !== "available") return "Source access unavailable";
	if (reference.kind === "output_revision") return "Exact output revision";
	if (reference.bundleDigestKind === "manifest")
		return "Saved artifact · manifest digest";
	return "Saved artifact";
}

function EvidenceTrustBadge({
	reference,
}: {
	reference: { kind: string; status: string; bundleDigestKind?: string | null };
}) {
	return (
		<Badge variant={reference.status === "available" ? "success" : "outline"}>
			{evidenceTrustLabel(reference)}
		</Badge>
	);
}

function EvidencePreview({
	workItemId,
	evidenceId,
}: {
	workItemId: string;
	evidenceId: string;
}) {
	const preview = useQuery({
		...workEvidencePreviewQueryOptions(workItemId, evidenceId),
		enabled: false,
	});
	return (
		<div className="grid gap-2">
			<Button
				size="sm"
				variant="secondary"
				onClick={() => void preview.refetch()}
				disabled={preview.isFetching}
			>
				{preview.isFetching ? "Loading preview…" : "Preview record"}
			</Button>
			<EvidencePreviewResult
				failed={preview.isError}
				preview={preview.data}
				error={preview.error}
				onRetry={() => preview.refetch({ cancelRefetch: false })}
				retrying={preview.isFetching}
			/>
		</div>
	);
}

function EvidencePreviewResult({
	error,
	onRetry,
	retrying,
	failed,
	preview,
}: {
	failed: boolean;
	error?: unknown;
	onRetry?: () => unknown;
	retrying?: boolean;
	preview:
		| {
				status: "available";
				text: string;
				truncated: boolean;
				imageDataUrl?: string;
		  }
		| { status: "external" }
		| { status: "unavailable" }
		| undefined;
}) {
	if (failed) {
		return (
			<LoadError
				title="Preview request failed"
				error={error}
				help="Tedix could not load this preview. Retry without changing the record."
				onRetry={onRetry}
				retrying={retrying}
			/>
		);
	}
	return preview?.status === "available" ? (
		<>
			<Surface className="max-h-64 overflow-auto p-3">
				{preview.imageDataUrl ? (
					<img
						src={preview.imageDataUrl}
						alt={OS_COPY.feed.evidencePreview}
						className="max-w-full"
					/>
				) : (
					<Text
						as="pre"
						role="body"
						className="whitespace-pre-wrap break-words"
					>
						{preview.text}
					</Text>
				)}
			</Surface>
			{preview.truncated ? (
				<Text role="label" tone="secondary">
					Preview truncated at 50 KiB. Open the source for the complete record.
				</Text>
			) : null}
		</>
	) : preview?.status === "external" ? (
		<Alert>
			<AlertTitle>Unverified external record</AlertTitle>
			<AlertDescription>
				Open the external source to inspect it. Tedix has not verified its
				bytes.
			</AlertDescription>
		</Alert>
	) : preview?.status === "unavailable" ? (
		<Alert variant="destructive">
			<AlertTitle>Preview unavailable</AlertTitle>
			<AlertDescription>
				Source access is unavailable or the record can still change.
			</AlertDescription>
		</Alert>
	) : null;
}

export function safeEvidenceHref(uri: string): string | null {
	try {
		const parsed = new URL(uri);
		return parsed.protocol === "https:" ? parsed.href : null;
	} catch {
		return null;
	}
}

export function EvidenceReference({
	uri,
	label,
	className,
	compact = false,
}: {
	uri: string;
	label: string;
	className?: string;
	compact?: boolean;
}) {
	const href = safeEvidenceHref(uri);
	if (href)
		return (
			<Link href={href} className={className}>
				{label}
			</Link>
		);
	return (
		<span
			className={className ? `grid gap-0.5 ${className}` : "grid gap-0.5"}
			title={compact ? uri : undefined}
		>
			<span>{label}</span>
			{compact ? (
				<ClipboardText
					size="sm"
					text={compactEvidenceUri(uri)}
					textToCopy={uri}
					className="max-w-full"
				/>
			) : (
				<Text as="code" role="label" tone="secondary" className="break-all">
					{uri}
				</Text>
			)}
		</span>
	);
}

function compactEvidenceUri(uri: string): string {
	if (uri.length <= 52) return uri;
	return `${uri.slice(0, 35)}…${uri.slice(-14)}`;
}

function evidenceDispositionVariant(disposition: string) {
	if (disposition === "accepted") return "success" as const;
	if (disposition === "rejected") return "error" as const;
	if (disposition === "superseded") return "outline" as const;
	return "warning" as const;
}
