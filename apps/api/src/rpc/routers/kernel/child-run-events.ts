import type { TediRuntimeEventRow } from "@tedix/db/queries/kernel-runtime-events/tedi-reads";
import { readCreditStop } from "@tedix/api-contract/schemas/runtime-entitlements";
import { latestActivityLabelFromEvents } from "./child-run-activity";
import { latestFinalAssistantContent } from "./child-run-assistant-result";
import {
	childRunPreviewFromEvents,
	hasStructuredToolResult,
	humanizeRunFailedPayload,
	workflowInspectionFromEvents,
} from "./child-run-event-result";
import { workstationProcessOutcomeFromArtifactEvent } from "./child-run-workstation";
import { stripTechnicalReport } from "./delegated-output";
import { classifyDelegatedStop } from "./delegated-stop";
import { declaredDelegationOutcome } from "./delegation-outcome";
import { nonNullRecord } from "./runtime-shared";
import { optionalString } from "@tedix/worker-kit/text";

function hasSubstantiveChildRunResult(
	rows: TediRuntimeEventRow[],
	preview: string | null,
): boolean {
	return (
		(preview !== null && preview.trim().length > 0) ||
		rows.some(
			(row) =>
				row.kind === "message.completed" || row.kind === "artifact.created",
		) ||
		// A child that produced its answer solely via a structured tool.completed
		// (no final assistant message) still counts as substantive — prevents a
		// tool-only success from being downgraded to "failed" by the disposition gate.
		hasStructuredToolResult(rows)
	);
}

export function summarizeChildRuntimeEvents(
	rows: TediRuntimeEventRow[],
	options: {
		/** The parent work order's verify command; a success without `Verification output:` is partial. */
		verifyCommand?: string | null;
	} = {},
): Record<string, unknown> | null {
	if (rows.length === 0) return null;
	const terminal = rows.find(
		(row) =>
			row.kind === "run.completed" ||
			row.kind === "run.failed" ||
			row.kind === "run.canceled",
	);
	// Prefer completed over failed/canceled when both events exist for the same
	// run_id (race: transient failed superseded by a real completed). Events are
	// DESC-ordered so this is a secondary safety net, not the primary mechanism.
	const hasCompletionEvent = rows.some((row) => row.kind === "run.completed");
	const completedPayload = nonNullRecord(
		rows.find((row) => row.kind === "run.completed")?.payload,
	);
	const structuredStopReason =
		optionalString(completedPayload?.stopReason) ?? null;
	// A workstation process artifact describes one subprocess, not the delegated
	// child run. Keep it visible as progress/evidence, but only a canonical
	// run.completed/run.failed/run.canceled event may settle the child.
	const workstationOutcome = rows
		.map(workstationProcessOutcomeFromArtifactEvent)
		.find((candidate) => candidate !== null);
	const hasPendingApproval =
		rows.some((row) => row.kind === "approval.requested") &&
		!rows.some((row) => row.kind === "approval.resolved");
	const latest = rows[0];
	// Keep Home-plan delegation previews aligned with direct delegation: only
	// accept assistant messages.
	const latestMessage = rows.find((row) => {
		if (row.kind !== "message.completed" && row.kind !== "message.delta") {
			return false;
		}
		const payload = nonNullRecord(row.payload);
		return payload?.role === undefined || payload.role === "assistant";
	});
	const latestPayload = nonNullRecord(latest?.payload);
	const messagePayload = nonNullRecord(latestMessage?.payload);
	const rawPreviewWithTechnical =
		latestMessage?.delta ??
		optionalString(messagePayload?.content) ??
		optionalString(messagePayload?.text) ??
		optionalString(latestPayload?.content) ??
		optionalString(latestPayload?.text) ??
		null;
	// The engineer-facing part of a final report stays in the child's own
	// event row (its evidence); the preview Home relays never carries it.
	const rawPreview =
		rawPreviewWithTechnical === null
			? null
			: stripTechnicalReport(rawPreviewWithTechnical) || null;
	// A runtime stop (structured reason or the `[Turn stopped early: …]`
	// marker) or a self-reported partial. It is `partial` only when the child
	// wrote something besides the markers; a marker-only stop produced no
	// output and is `failed`, carrying the stop reason so Home can say why.
	const stop =
		terminal?.kind === "run.completed"
			? classifyDelegatedStop({
					assistantText: latestFinalAssistantContent(rows) ?? rawPreview,
					structuredStopReason,
					verifyCommand: options.verifyCommand ?? null,
				})
			: null;
	// Latest live-activity label for the CLI panel ("calling <tool>", "responding…").
	// Derived from the most-recent meaningful event; null when no event qualifies.
	const latestActivityLabel = latestActivityLabelFromEvents(rows);
	const kernelWorkflowInspect = workflowInspectionFromEvents(rows);
	const status =
		terminal?.kind === "run.completed"
			? stop
				? stop.outcome
				: // Disposition gate: a bare run.completed with no substantive result
					// (dropped-runtime / succeededLost shape) is NOT a clean completion —
					// the child produced no answer, so treat it as failed to surface the
					// gap rather than returning an empty work card.
					hasSubstantiveChildRunResult(rows, rawPreview)
					? "completed"
					: "failed"
			: terminal?.kind === "run.failed"
				? // Race guard: if a run.completed also exists, completed wins.
					hasCompletionEvent
					? "completed"
					: "failed"
				: terminal?.kind === "run.canceled"
					? "canceled"
					: hasPendingApproval
						? "requires_approval"
						: rows.some((row) => row.kind === "message.delta")
							? "streaming"
							: // A bounded recent window can lose run.started while the
								// same child continues executing tools and model steps.
								rows.some(
										(row) =>
											row.kind === "run.started" ||
											row.kind === "tool.started" ||
											row.kind === "tool.completed" ||
											row.kind === "tool.failed" ||
											row.kind === "step.completed",
								  )
								? "running"
								: "queued";
	// For run.failed, prefer a humanized preview from the terminal payload so the
	// orphan-sweep runtime drop no longer renders as a causeless "child run failed".
	const terminalPayload =
		terminal?.kind === "run.failed"
			? nonNullRecord(terminal.payload)
			: undefined;
	const failedPreview = terminalPayload
		? humanizeRunFailedPayload(terminalPayload)
		: null;
	const creditPreview = readCreditStop(failedPreview) ? failedPreview : null;
	return {
		childRunEventCount: rows.length,
		childRunLatestEventAt: latest?.createdAt ?? null,
		childRunLatestEventKind: latest?.kind ?? null,
		// Short live-activity label for the CLI panel (e.g. "calling workers_builds…").
		// Null when no meaningful activity event is present (fail-soft).
		childRunLatestActivityLabel: latestActivityLabel,
		// Prefer the canonical `Raw result: …` envelope for a structured child
		// result so the Tedix OS typed-card detector activates; prose otherwise.
		// For run.failed with no other content, use the humanized failure reason.
		childRunPreview:
			creditPreview ??
			(failedPreview !== null && rawPreview === null
				? failedPreview
				: workstationOutcome && rawPreview === null
					? workstationOutcome.preview
					: stop?.outcome === "failed" && !stop.output
						? `No output was produced. ${stop.detail}`
						: childRunPreviewFromEvents(
								rows,
								rawPreview,
								latestMessage ?? latest,
							)),
		childRunStatus: status,
		childTaskOutcome: declaredDelegationOutcome(
			latestFinalAssistantContent(rows),
		),
		childRunStopReason: stop?.stopReason ?? null,
		...(stop ? { childRunStopDetail: stop.detail } : {}),
		...(stop?.blocker ? { childRunBlocker: stop.blocker } : {}),
		childRunTerminalAt: terminal?.createdAt ?? null,
		childRunTerminalEventKind: terminal?.kind ?? null,
		...(kernelWorkflowInspect ? { kernelWorkflowInspect } : {}),
	};
}
