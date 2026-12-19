import { asString, TERMINAL_RUN_STATUSES } from "./chat-card-data";
import {
	type CardRunLinkProps,
	ExecutionLinkChip,
	RunStatusChip,
} from "./chat-cards";
import {
	ArrowCounterClockwise,
	CaretRight,
	Check,
	StopCircle,
	TreeStructure,
	Warning,
	X,
} from "@phosphor-icons/react";
import type { TediRunStatus } from "@tedix/api-contract/schemas/cognitive-runtime-enums";
import type { HomeRun } from "@tedix/api-contract/schemas/kernel-runs";
import type { ComponentType, ReactNode } from "react";
import { useState } from "react";
import { Badge, type BadgeVariant } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import {
	Collapsible,
	CollapsibleContent,
	CollapsibleTrigger,
} from "@/components/kumo/collapsible";
import { Loader } from "@/components/kumo/loader";
import { Text } from "@/components/kumo/text";
import { sentenceCase } from "@/lib/format";
import { formatDurationBetween, formatDurationMs } from "@/lib/time";
import {
	DELEGATION_IDLE_NOTICE_AFTER_MS,
	shortAge,
} from "@/lib/delegation-activity";
import {
	plainFailure,
	plainRuntimeLabel,
} from "@/lib/delegation-activity-labels";
import type {
	DelegationLiveState,
	DelegationStep,
} from "@/lib/delegation-activity-types";
import { useCreditShare } from "@/lib/use-credit-share";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";
import { cn } from "@/lib/utils";
import { asRecord } from "@tedix/api-contract/utils/is-record";

export type DelegationWork = {
	/** Parent Home run id — the cancel/steer/retry target. */
	runId: string;
	childRunId: string | null;
	delegatedTediId: string | null;
	status: TediRunStatus;
	/** Activity or failure reason from the durable parent run, in plain words. */
	activityLabel?: string | null;
	/** The runtime's own failure record, kept for a hover title. */
	failure?: { reason: string | null; error: string | null } | null;
	/**
	 * How a terminal run that produced no result should read: `needs_you` when
	 * the worker was blocked on something only the person can connect or
	 * allow, `blocked` when it stopped before producing anything.
	 */
	outcome?: "needs_you" | "blocked" | null;
	/**
	 * `metadata.delegationProof` on the parent run: the kernel's verdict on the
	 * delegated result's evidence. Rendered as a chip, never as prose — the
	 * assistant body no longer carries proof notes.
	 */
	proof?: DelegationProof | null;
	/**
	 * Timing and usage of the parent run plus the delegated run's own settled
	 * charge, for live progress and the summary.
	 */
	timing?: Pick<
		HomeRun,
		| "progress"
		| "createdAt"
		| "startedAt"
		| "completedAt"
		| "updatedAt"
		| "usage"
		| "settledCharge"
	>;
};

type DelegationProof = { verdict: string; note: string | null };

/** Reads `metadata.delegationProof = { verdict, note }` off a run. */
function delegationProofFromRun(run: HomeRun): DelegationProof | null {
	const proof = asRecord(asRecord(run.metadata)?.delegationProof);
	if (!proof || typeof proof.verdict !== "string" || !proof.verdict.trim()) {
		return null;
	}
	return {
		verdict: proof.verdict.trim(),
		note:
			typeof proof.note === "string" && proof.note.trim()
				? proof.note.trim()
				: null,
	};
}

const PROOF_VERDICT_VARIANTS: Record<string, BadgeVariant> = {
	verified: "success",
	proven: "success",
	passed: "success",
	unverified: "warning",
	partial: "warning",
	inconclusive: "warning",
	failed: "error",
	refuted: "error",
	rejected: "error",
};

function DelegationProofChip({ proof }: { proof: DelegationProof }) {
	const verdict = sanitizeUntrustedText(proof.verdict);
	const note = proof.note ? sanitizeUntrustedText(proof.note) : null;
	return (
		<Badge
			data-slot="delegation-proof"
			data-verdict={verdict.toLowerCase()}
			title={note ?? undefined}
			variant={PROOF_VERDICT_VARIANTS[verdict.toLowerCase()] ?? "secondary"}
		>
			Proof: {sentenceCase(verdict)}
		</Badge>
	);
}

/**
 * Projects a run-set row into delegation-card state; null when the run
 * delegated nothing. `delegatedTediId`/`childRunId` also arrive on the
 * parent-stream `message.completed`/terminal payloads — the run set is the
 * durable join.
 */
function delegationFromRun(run: HomeRun): DelegationWork | null {
	const childRunId = run.childRunId ?? null;
	const delegatedTediId = run.delegatedTediId ?? null;
	if (!childRunId && !delegatedTediId) return null;
	const metadata = asRecord(run.metadata);
	const childStatus = metadata?.childRunStatus;
	const status =
		!TERMINAL_RUN_STATUSES.has(run.status) &&
		(childStatus === "failed" ||
			childStatus === "completed" ||
			childStatus === "canceled")
			? childStatus
			: run.status;
	const envelope = asRecord(metadata?.delegationFailure);
	const failure =
		status === "failed"
			? {
					reason: asString(envelope?.reason) ?? null,
					error:
						asString(envelope?.error) ??
						asString(metadata?.childRunPreview) ??
						run.progress?.detail ??
						null,
				}
			: null;
	return {
		runId: run.id,
		childRunId,
		delegatedTediId,
		status,
		activityLabel: failure
			? plainFailure(failure)
			: plainRuntimeLabel(run.progress?.label ?? run.progress?.detail),
		failure,
		outcome: delegationOutcomeFromMetadata(status, metadata),
		proof: delegationProofFromRun(run),
		timing: {
			progress: run.progress,
			createdAt: run.createdAt,
			startedAt: run.startedAt,
			completedAt: run.completedAt,
			updatedAt: run.updatedAt,
			usage: run.usage,
			settledCharge: run.settledCharge,
		},
	};
}

/**
 * A blocked child (`childRunStopReason: "blocked"` / `childRunBlocker`) needs
 * the person; a child that stopped before producing anything was blocked by
 * its own limits. Everything else keeps the status verb.
 */
function delegationOutcomeFromMetadata(
	status: TediRunStatus,
	metadata: Record<string, unknown> | null,
): "needs_you" | "blocked" | null {
	if (!metadata || (status !== "failed" && status !== "completed")) return null;
	if (
		metadata.childRunStopReason === "blocked" ||
		asRecord(metadata.childRunBlocker)
	)
		return "needs_you";
	if (
		status === "failed" &&
		typeof metadata.childRunStopReason === "string" &&
		typeof metadata.childRunPreview === "string" &&
		/^No output was produced\b/.test(metadata.childRunPreview)
	)
		return "blocked";
	return null;
}

/**
 * Deduplicates delegation cards by delegated work identity
 * (`childRunId ?? runId`): N run-set rows carrying the same child run must
 * render ONE card. A terminal row beats an active one; among equals the
 * newest `createdAt` wins, so the card always shows the latest status.
 */
export function dedupeDelegations(runs: readonly HomeRun[]): DelegationWork[] {
	const byKey = new Map<
		string,
		{ work: DelegationWork; createdAt: number; terminal: boolean }
	>();
	for (const run of runs) {
		const work = delegationFromRun(run);
		if (!work) continue;
		const key = work.childRunId ?? work.runId;
		const terminal = TERMINAL_RUN_STATUSES.has(work.status);
		const createdAt = Date.parse(run.createdAt) || 0;
		const existing = byKey.get(key);
		const wins =
			!existing ||
			(terminal && !existing.terminal) ||
			(terminal === existing.terminal && createdAt >= existing.createdAt);
		if (wins) byKey.set(key, { work, createdAt, terminal });
	}
	return [...byKey.values()].map((entry) => entry.work);
}

/** The inline activity list shows only this many of the newest steps. */
const DELEGATION_ACTIVITY_LIMIT = 12;

export function DelegationWorkCard({
	work,
	tediName,
	LinkComponent,
	live,
	onStop,
	onRetry,
	pending = false,
}: {
	work: DelegationWork;
	/** Display name for the delegated tedi; never present an opaque id as a name. */
	tediName?: string | null;
	LinkComponent?: ComponentType<CardRunLinkProps>;
	/** Live progress, timing and child activity; absent renders the plain row. */
	live?: DelegationLiveState | null;
	/** Cancels the delegation (the parent Home run). */
	onStop?: () => void;
	/** Cancels a stalled delegation and starts it again. */
	onRetry?: () => void;
	/** A stop/retry is in flight: both controls stay busy until it lands. */
	pending?: boolean;
}) {
	const active = work.status === "queued" || work.status === "running";
	const who = sanitizeUntrustedText(tediName ?? "").trim() || "a tedi";
	const stalled = live?.phase === "stalled";
	const step = work.failure
		? plainFailure({ ...work.failure, who })
		: live
			? live.currentStep
			: work.activityLabel;
	// The runtime's own words stay one hover away.
	const stepTitle = work.failure?.error ?? step;
	const meta = live
		? [
				live.phase === "queued"
					? "Waiting to start"
					: live.elapsedMs != null && live.elapsedMs >= 1_000
						? `${active ? "Running" : "Took"} ${formatDurationMs(Math.floor(live.elapsedMs / 1_000) * 1_000)}`
						: null,
				live.idleMs != null &&
				!stalled &&
				live.idleMs >= DELEGATION_IDLE_NOTICE_AFTER_MS
					? `last activity ${shortAge(live.idleMs)} ago`
					: null,
			].filter(Boolean)
		: [];
	return (
		<li
			data-slot="delegation-work-card"
			data-run-status={work.status}
			data-phase={live?.phase}
			className="flex w-full justify-start"
		>
			<div className="flex min-w-0 max-w-full flex-1 flex-col gap-1 rounded-xl px-1.5 py-1 text-kumo-subtle">
				<span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
					{/* Decorative — see the note in `ToolCallCard`. */}
					<span
						aria-hidden="true"
						className="flex size-5 shrink-0 items-center justify-center"
					>
						{stalled ? (
							<Warning size={15} className="text-kumo-warning" />
						) : active ? (
							<Loader aria-label={`${who} is working`} size={15} />
						) : (
							<TreeStructure size={15} />
						)}
					</span>
					<Text as="span" truncate className="flex-1">
						<Text as="strong" weight="medium">
							{who}
						</Text>
						{active && !stalled ? " is working on this" : ""}
					</Text>
					{stalled ? (
						<Badge variant="warning" data-status="stalled">
							May be stuck
						</Badge>
					) : !live || live.phase === "waiting" ? (
						// A live card says "Running" in its timing line; the chip
						// stays for states that line does not name.
						<RunStatusChip status={work.status} />
					) : null}
					{work.proof ? <DelegationProofChip proof={work.proof} /> : null}
					<ExecutionLinkChip
						runId={work.runId}
						branch={work.childRunId ?? undefined}
						label="Details"
						LinkComponent={LinkComponent}
					/>
				</span>
				{step && !stalled ? (
					<Text
						as="span"
						role="label"
						tone="secondary"
						truncate
						className="pl-7"
						data-slot="delegation-step"
						title={sanitizeUntrustedText(stepTitle ?? step)}
					>
						{sanitizeUntrustedText(step)}
					</Text>
				) : null}
				{meta.length ? (
					<Text
						as="span"
						role="caption"
						tone="secondary"
						className="pl-7 tabular-nums"
						data-slot="delegation-timing"
					>
						{meta.join(" · ")}
					</Text>
				) : null}
				{stalled && live?.idleMs != null ? (
					<span
						role="status"
						data-slot="delegation-stalled"
						className="flex min-w-0 flex-col items-start gap-2 pl-7"
					>
						<Text as="span" role="label" tone="warning">
							No activity for {shortAge(live.idleMs)}. It may be stuck.
						</Text>
						<span
							className="flex items-center gap-2"
							aria-busy={pending || undefined}
						>
							{onStop ? (
								<Button
									size="sm"
									variant="outline"
									icon={<StopCircle size={14} />}
									disabled={pending}
									onClick={() => onStop()}
								>
									Stop
								</Button>
							) : null}
							{onRetry ? (
								<Button
									size="sm"
									variant="outline"
									icon={<ArrowCounterClockwise size={14} />}
									disabled={pending}
									onClick={() => onRetry()}
								>
									Stop and retry
								</Button>
							) : null}
						</span>
					</span>
				) : null}
				{live?.steps.length ? (
					<DelegationActivityList steps={live.steps} />
				) : null}
			</div>
		</li>
	);
}

const STEP_ICONS: Record<DelegationStep["status"], ReactNode> = {
	running: <Loader size={12} aria-hidden />,
	completed: <Check size={12} aria-hidden className="text-kumo-success" />,
	failed: <X size={12} aria-hidden className="text-kumo-danger" />,
};

/** The child run's steps, newest last, behind one quiet disclosure. */
function DelegationActivityList({
	steps,
	defaultOpen = false,
}: {
	steps: readonly DelegationStep[];
	defaultOpen?: boolean;
}) {
	const [open, setOpen] = useState(defaultOpen);
	const failed = steps.filter((step) => step.status === "failed").length;
	// Long runs keep only the newest steps on screen; the drawer has them all.
	const shown = steps.slice(-DELEGATION_ACTIVITY_LIMIT);
	const hiddenCount = steps.length - shown.length;
	return (
		<Collapsible open={open} onOpenChange={setOpen} className="pl-7">
			<CollapsibleTrigger
				data-slot="delegation-activity-toggle"
				flush
				className="min-h-6"
			>
				<Text as="span" role="caption" tone="secondary">
					{steps.length} step{steps.length === 1 ? "" : "s"}
					{failed ? ` · ${failed} failed` : ""}
				</Text>
				<CaretRight
					size={11}
					aria-hidden
					className={cn("transition-transform", open && "rotate-90")}
				/>
			</CollapsibleTrigger>
			<CollapsibleContent>
				<ol
					data-slot="delegation-activity"
					aria-label="Steps"
					className="m-0 mt-1 grid list-none gap-0.5 border-kumo-hairline border-l p-0 pl-3"
				>
					{hiddenCount > 0 ? (
						<Text as="li" role="caption" tone="secondary">
							{hiddenCount} earlier {hiddenCount === 1 ? "step" : "steps"} in
							Details
						</Text>
					) : null}
					{shown.map((step) => (
						<li
							key={step.id}
							data-step-status={step.status}
							data-attempts={step.attempts > 1 ? step.attempts : undefined}
							className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-2"
						>
							<span className="flex size-4 shrink-0 items-center justify-center">
								{STEP_ICONS[step.status]}
							</span>
							<Text
								as="span"
								role="caption"
								truncate
								title={step.detail ?? undefined}
							>
								{step.label}
								{step.retries
									? ` after ${step.retries} ${step.retries === 1 ? "retry" : "retries"}`
									: step.attempts > 1
										? ` ×${step.attempts}`
										: ""}
							</Text>
							<Text
								as="span"
								role="caption"
								tone="secondary"
								className="shrink-0 tabular-nums"
							>
								{step.status === "running"
									? "Running"
									: step.status === "failed"
										? "Failed"
										: (formatDurationMs(step.durationMs) ?? "Done")}
							</Text>
							{step.status === "failed" && step.failureReason ? (
								<Text
									as="span"
									role="caption"
									tone="secondary"
									truncate
									className="col-start-2 col-end-4"
									title={sanitizeUntrustedText(step.failureReason)}
								>
									{sanitizeUntrustedText(step.failureReason)}
								</Text>
							) : null}
						</li>
					))}
				</ol>
			</CollapsibleContent>
		</Collapsible>
	);
}

/**
 * A finished delegation, folded to one line under its answer: who did it, how
 * it ended, how long it took and what it cost when that is recorded.
 */
export function DelegationSummaryRow({
	work,
	tediName,
	LinkComponent,
}: {
	work: DelegationWork;
	tediName?: string | null;
	LinkComponent?: ComponentType<CardRunLinkProps>;
}) {
	const who = sanitizeUntrustedText(tediName ?? "").trim() || "A tedi";
	const timing = work.timing;
	const duration = timing
		? formatDurationBetween(
				timing.startedAt ?? timing.createdAt,
				timing.completedAt ?? timing.updatedAt,
			)
		: null;
	const verb =
		work.outcome === "needs_you"
			? "needs you"
			: work.outcome === "blocked"
				? "was blocked"
				: work.status === "completed"
					? "finished"
					: work.status === "failed"
						? "stopped with an error"
						: work.status === "canceled"
							? "was stopped"
							: sentenceCase(work.status).toLowerCase();
	// Only the delegated run's own settled charge is its cost; the parent run's
	// `usage.costUsd` is the kernel's routing call and would misstate it.
	// Shown as a share of this month's credits, never a count; omitted when
	// the viewer cannot read billing.
	const share = useCreditShare(timing?.settledCharge?.credits);
	const parts = [
		`${who} ${verb}${duration ? ` in ${duration}` : ""}`,
		share ? `${share.label} of this month's credits` : null,
	].filter(Boolean);
	return (
		<li
			data-slot="delegation-summary"
			data-run-status={work.status}
			className="flex w-full min-w-0 items-center gap-2 px-1.5 text-kumo-subtle"
		>
			<span
				aria-hidden="true"
				className="flex size-5 shrink-0 items-center justify-center"
			>
				{work.status === "completed" ? (
					<Check size={14} className="text-kumo-success" />
				) : work.status === "failed" ? (
					<X size={14} className="text-kumo-danger" />
				) : (
					<TreeStructure size={14} />
				)}
			</span>
			<Text
				as="span"
				role="label"
				tone="secondary"
				className="min-w-0 flex-1 tabular-nums [overflow-wrap:anywhere]"
			>
				{parts.join(" · ")}
			</Text>
			{work.proof ? <DelegationProofChip proof={work.proof} /> : null}
			<ExecutionLinkChip
				runId={work.runId}
				branch={work.childRunId ?? undefined}
				label="Details"
				appearance="inline"
				LinkComponent={LinkComponent}
			/>
		</li>
	);
}
