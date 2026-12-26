import { CloudCheck, Lightning, PlugsConnected } from "@phosphor-icons/react";
import type { SkillRun } from "@tedix/api-contract/schemas/skill-run-schemas";
import type {
	SkillWorkflowStep,
	SkillWorkflowToolCall,
} from "@tedix/api-contract/schemas/skill-move-schemas";
import type { WorkflowDefinitionHealth } from "@tedix/api-contract/contracts/workflows";
import { Badge, type BadgeVariant } from "@/components/kumo/badge";
import { IconFrame } from "@/components/kumo/icon-frame";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import {
	useOsFormattingPreferences,
	humanize,
	sentenceCase,
} from "@/lib/format";
import { absoluteTime, formatDurationMs, relativeTime } from "@/lib/time";
import {
	definitionDriftLabel,
	definitionHealthLabel,
	definitionNoteLabel,
} from "@/components/run-definition-health";
import { summarizeEventEvidence } from "@/components/run-event-gates";
import { toolCallTarget } from "@/components/run-tool-call-target";

export type ReconciliationTone = "done" | "active" | "warn" | "blocked";

const RECONCILIATION_VARIANTS: Record<ReconciliationTone, BadgeVariant> = {
	done: "success",
	active: "info",
	warn: "warning",
	blocked: "error",
};

/**
 * How much the stored row can still be trusted against Cloudflare Workflows.
 * A retired instance is a permanent fence (never restartable), an unreconciled
 * terminal row is unverified, and a stale in-flight row is drifting.
 */
function reconciliationTone(
	run: Pick<SkillRun, "status" | "workflowRetiredAt" | "lastReconciledAt">,
): ReconciliationTone {
	if (run.workflowRetiredAt) return "blocked";
	if (!run.lastReconciledAt) return "warn";
	return run.status === "queued" ||
		run.status === "running" ||
		run.status === "paused"
		? "active"
		: "done";
}

function reconciliationLabel(
	run: Pick<SkillRun, "status" | "workflowRetiredAt" | "lastReconciledAt">,
): string {
	if (run.workflowRetiredAt) return "Instance retired";
	if (!run.lastReconciledAt) return "Never reconciled";
	return "Reconciled";
}

/**
 * The engine snapshot is an opaque Cloudflare Workflows lifecycle record whose
 * shape moves with the engine version. Only the lifecycle status is stable
 * enough to render; everything else stays in the step evidence.
 */
function engineStatusLabel(
	engine: Record<string, unknown> | null | undefined,
): string | null {
	if (!engine) return null;
	const status = engine.status;
	return typeof status === "string" && status.length > 0
		? humanize(status)
		: null;
}

export function RunToolCallRow({ call }: { call: SkillWorkflowToolCall }) {
	const detail: string[] = [`step ${call.name}`];
	if (call.attempt != null && call.attempt > 1) {
		detail.push(`try ${call.attempt}`);
	}
	if (call.phase) detail.push(call.phase);
	const duration = formatDurationMs(call.durationMs);
	if (duration) detail.push(duration);
	detail.push(call.status ?? call.outcome);

	const receipt: string[] = [];
	if (call.callId) receipt.push(`call ${call.callId}`);
	if (call.idempotencyKey) {
		receipt.push(`idempotency ${call.idempotencyKey}`);
	} else if (call.idempotencyRequested) {
		receipt.push("idempotency requested, no key returned");
	}
	if (call.providerConfirmation) {
		receipt.push(`provider ${call.providerConfirmation}`);
	}

	return (
		<li className="flex min-w-0 items-start gap-3 px-3 py-2">
			<IconFrame appearance="fill">
				<PlugsConnected size={18} />
			</IconFrame>
			<span className="flex min-w-0 flex-1 flex-col gap-0.5">
				<Text
					as="strong"
					data-outcome={call.outcome}
					role="body"
					weight="medium"
					tone={call.outcome === "failure" ? "error" : "strong"}
					className="truncate"
				>
					{toolCallTarget(call)}
				</Text>
				<Text as="span" role="label" tone="secondary" className="tabular-nums">
					{detail.join(" · ")}
				</Text>
				{receipt.length > 0 && (
					<Text
						as="span"
						role="label"
						tone="secondary"
						className="truncate tabular-nums"
					>
						{receipt.join(" · ")}
					</Text>
				)}
			</span>
		</li>
	);
}

export function RunEventGateRow({ step }: { step: SkillWorkflowStep }) {
	useOsFormattingPreferences();
	const waiting = step.status === "waiting";
	const eventType =
		step.data && typeof step.data === "object"
			? (((step.data as Record<string, unknown>).eventType as
					| string
					| undefined) ?? null)
			: null;
	const evidence = summarizeEventEvidence(step);
	const detail: string[] = [];
	const waited = formatDurationMs(step.durationMs);
	if (waited) detail.push(waiting ? `waiting ${waited}` : `waited ${waited}`);
	if (step.createdAt) detail.push(relativeTime(step.createdAt));
	detail.push(`epoch ${step.executionEpoch}`);

	return (
		<li className="flex min-w-0 items-start gap-3 px-3 py-2">
			<IconFrame appearance="fill">
				<Lightning size={18} />
			</IconFrame>
			<span className="flex min-w-0 flex-1 flex-col gap-0.5">
				<span className="flex flex-wrap items-center gap-1.5">
					<Badge
						variant={waiting ? "warning" : "success"}
						data-status={step.status ?? step.outcome}
					>
						{waiting ? "Waiting" : sentenceCase(step.status ?? step.outcome)}
					</Badge>
					<Text
						as="strong"
						role="body"
						tone="strong"
						weight="medium"
						className="truncate"
					>
						{eventType ?? step.name}
					</Text>
				</span>
				<Text as="span" role="label" tone="secondary" className="tabular-nums">
					{eventType ? `${step.name} · ` : ""}
					{detail.join(" · ")}
				</Text>
				{evidence && (
					<Text
						as="code"
						role="label"
						tone="mono-secondary"
						className="truncate"
					>
						{evidence}
					</Text>
				)}
			</span>
		</li>
	);
}

/**
 * Cloudflare reconciliation evidence for one run: which workflow binding
 * namespace it was dispatched into, when the reconciler last compared the
 * stored row against the engine, the operator-restart epoch state, and the
 * owning definition's drift/execution-surface health.
 */
export function RunReconciliationPanel({
	run,
	definitionHealth,
	definitionEvidenceTruncated = false,
}: {
	run: Pick<
		SkillRun,
		| "status"
		| "runtimeEnvironment"
		| "lastReconciledAt"
		| "executionEpoch"
		| "restartRequestedAt"
		| "workflowRetiredAt"
		| "workflowInstanceId"
		| "engine"
	>;
	definitionHealth?: WorkflowDefinitionHealth;
	/**
	 * The health page did not cover every definition, so a missing match means
	 * "not on this page", not "no drift evidence". Without this the tail of a
	 * large org silently loses reconciliation evidence.
	 */
	definitionEvidenceTruncated?: boolean;
}) {
	useOsFormattingPreferences();
	const tone = reconciliationTone(run);
	const engineStatus = engineStatusLabel(run.engine);
	const surface = definitionHealth?.executionSurface;
	return (
		<Surface className="grid gap-2 px-4 py-3">
			<div className="flex flex-wrap items-center gap-2">
				<span className="flex size-6 items-center justify-center text-kumo-subtle">
					<CloudCheck size={16} />
				</span>
				<Badge variant={RECONCILIATION_VARIANTS[tone]} data-tone={tone}>
					{reconciliationLabel(run)}
				</Badge>
				<Text as="span" role="label" tone="secondary" className="tabular-nums">
					{run.runtimeEnvironment} binding
					{" · instance "}
					{run.workflowInstanceId}
				</Text>
			</div>
			{run.workflowRetiredAt && (
				<Text as="p" role="label" tone="error" className="m-0">
					This automation run was permanently retired{" "}
					<time dateTime={run.workflowRetiredAt}>
						{relativeTime(run.workflowRetiredAt)}
					</time>{" "}
					— it can never be re-entered or restarted. A retry starts a new run.
				</Text>
			)}
			<ul className="type-tedix-label m-0 flex list-none flex-wrap gap-x-6 gap-y-1 p-0 text-kumo-subtle tabular-nums [&_strong]:font-medium [&_strong]:text-kumo-default">
				<li>
					Run number <strong>{run.executionEpoch}</strong>
				</li>
				<li>
					Last reconciled{" "}
					<strong>
						{run.lastReconciledAt ? (
							<time
								dateTime={run.lastReconciledAt}
								title={absoluteTime(run.lastReconciledAt)}
							>
								{relativeTime(run.lastReconciledAt)}
							</time>
						) : (
							"never"
						)}
					</strong>
				</li>
				{run.restartRequestedAt && (
					<li>
						Restart requested{" "}
						<strong>
							<time dateTime={run.restartRequestedAt}>
								{relativeTime(run.restartRequestedAt)}
							</time>
						</strong>
					</li>
				)}
				{engineStatus && (
					<li>
						Engine status <strong>{engineStatus}</strong>
					</li>
				)}
			</ul>
			{!definitionHealth && definitionEvidenceTruncated && (
				<Text as="p" role="label" tone="secondary" className="m-0">
					The version check for this skill was not loaded: this workspace has
					more skills than one page shows. A missing check does not mean the
					skill is healthy.
				</Text>
			)}
			{definitionHealth && (
				<ul className="type-tedix-label m-0 flex list-none flex-wrap gap-x-6 gap-y-1 p-0 text-kumo-subtle tabular-nums [&_strong]:font-medium [&_strong]:text-kumo-default">
					<li>
						Skill health{" "}
						<strong>
							{definitionHealthLabel(definitionHealth.healthStatus)}
						</strong>
					</li>
					<li>
						Version{" "}
						<strong>
							{definitionDriftLabel(definitionHealth.driftStatus)}
						</strong>
					</li>
					{surface && (
						<li>
							Runs on{" "}
							<strong>
								{surface.binding}
								{surface.available ? "" : " · unavailable"}
							</strong>
						</li>
					)}
				</ul>
			)}
			{definitionHealth?.notes.length ? (
				<ul className="type-tedix-caption m-0 list-disc pl-4 text-kumo-subtle">
					{definitionHealth.notes.map((note) => (
						<li key={note}>{definitionNoteLabel(note)}</li>
					))}
				</ul>
			) : null}
		</Surface>
	);
}
