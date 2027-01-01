import { baseErrorConstructors } from "@tedix/api-contract/errors";
import {
	BILLING_FIGURES_PATH,
	toolReturnsBillingFigures,
} from "@tedix/api-contract/utils/billing-figure-tools";
import { publicWorkText } from "@tedix/api-contract/utils/work-billing-notes";
import { requireOrgId } from "../../org-scope";
import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import type { BaseContext } from "../../orpc";
import {
	readChildRunCompletedMessageRows,
	readChildRunEvidenceRows,
	readChildRunRetryRows,
} from "./child-run-evidence-rows";
import {
	classifyDelegatedStop,
	type DelegatedStopClassification,
	isStructuredDelegatedStopReason,
} from "./delegated-stop";
import {
	declaredDelegationOutcome,
	type DeclaredDelegationOutcome,
} from "./delegation-outcome";
import { nonNullRecord } from "./runtime-shared";
import { isToolErrorString } from "./child-run-event-result";
import {
	type ChildRunLiveness,
	computeChildRunLiveness,
} from "./child-run-liveness";
import {
	type ChildRunFinalAssistantResult,
	childRunFinalAssistantResultFromEvents,
	FINAL_ASSISTANT_MESSAGE_CHAR_CAP,
	latestFinalAssistantContent,
	ownKeyFallbackFromEvents,
} from "./child-run-assistant-result";
import { optionalString } from "@tedix/worker-kit/text";

/**
 * Hard char budget for the assembled full-result transcript passed to the
 * synthesis LLM — matches the L0 flat-cap so no single delegation can exceed
 * the context window.
 */
const DELEGATION_RESULT_CHAR_BUDGET = 24_576;

/**
 * Read the FULL result transcript for a single completed child delegation run.
 * Assembles an ORDERED, chronological transcript from:
 *   - `message.completed` payload.content (full, no char cap)
 *   - Structured `tool.completed` payloads (data ?? result, errors skipped)
 *   - Artifact titles/refs
 * Hard-capped at {@link DELEGATION_RESULT_CHAR_BUDGET} (24 576 chars).
 * Fail-soft: read errors → null (never throws).
 *
 * Exported for injection into {@link KernelTurnWorkDeps.readChildRunFullResult}.
 */
export async function readChildRunFullResult(
	context: BaseContext,
	input: {
		tediId: string;
		runId: string;
		organizationId: string;
		eventLimit?: number;
		artifactLimit?: number;
		includeMappedWorkstationRun?: boolean;
	},
): Promise<string | null> {
	return (await readChildRunResultAndLiveness(context, input)).transcript;
}

/**
 * Read BOTH the full transcript AND the {@link ChildRunLiveness} from ONE event
 * ledger query. Liveness describes observed execution separately from the task
 * outcome; the transcript-only {@link readChildRunFullResult} wraps
 * this and drops the liveness for callers that don't need it.
 */
export async function readChildRunResultAndLiveness(
	context: BaseContext,
	input: {
		tediId: string;
		runId: string;
		organizationId: string;
		eventLimit?: number;
		artifactLimit?: number;
		includeMappedWorkstationRun?: boolean;
		/** The parent work order's verify command; a success without `Verification output:` is partial. */
		verifyCommand?: string | null;
	},
): Promise<{
	transcript: string | null;
	/** The child's own final message, without tool results. */
	answer: string | null;
	liveness: ChildRunLiveness | null;
	/** Structured runtime stop reason from `run.completed`, or null. */
	stopReason: string | null;
	/** Full stop classification (partial vs no-output failed), or null. */
	stop: DelegatedStopClassification | null;
	declaredOutcome: DeclaredDelegationOutcome | null;
	/** False only when the authoritative child ledger could not be read. */
	readAvailable: boolean;
}> {
	try {
		let { eventRows, artifactRows, eventReadAvailable, observedRunIds } =
			await readChildRunEvidenceRows(context, {
				tediId: input.tediId,
				runId: input.runId,
				organizationId: input.organizationId ?? requireOrgId(context),
				eventLimit: input.eventLimit ?? 120,
				artifactLimit: input.artifactLimit ?? 8,
				includeMappedWorkstationRun:
					input.includeMappedWorkstationRun ??
					input.runId.includes(":workstation:"),
			});

		// Later tool/transport events can evict the final answer from the mixed window.
		// Recover it through the existing kind-filtered ledger query, bounded to one page.
		if (eventReadAvailable && latestFinalAssistantContent(eventRows) === null) {
			const finalRows = await readChildRunCompletedMessageRows(context, {
				organizationId: input.organizationId,
				tediId: input.tediId,
				runIds: observedRunIds,
			});
			if (latestFinalAssistantContent(finalRows) === null) {
				throw baseErrorConstructors.SERVICE_UNAVAILABLE({
					message:
						"Latest final assistant result is unavailable in the bounded child ledger read",
				});
			}
			const seen = new Set(eventRows.map((row) => row.id));
			eventRows = [
				...eventRows,
				...finalRows.filter((row) => !seen.has(row.id)),
			].sort(
				(a, b) =>
					b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id),
			);
		}

		const liveness = computeChildRunLiveness(eventRows);
		const completedPayload = nonNullRecord(
			eventRows.find((row) => row.kind === "run.completed")?.payload,
		);
		const structuredStopReason =
			optionalString(completedPayload?.stopReason) ?? null;
		const stopReason = isStructuredDelegatedStopReason(structuredStopReason)
			? structuredStopReason
			: null;
		const priorityParts: string[] = [];
		if (stopReason) {
			priorityParts.push(
				`[partial-result]\nstopReason=${stopReason}; continuation and fresh verification are required.`,
			);
		}

		const assistantParts: string[] = [];
		const finalAssistantContent = latestFinalAssistantContent(eventRows);
		for (const row of eventRows) {
			if (row.kind !== "message.completed") continue;
			const payload = nonNullRecord(row.payload);
			if (payload?.role !== undefined && payload.role !== "assistant") continue;
			const content =
				typeof payload?.content === "string"
					? publicWorkText(payload.content.trim())
					: "";
			if (content) {
				const bounded =
					content.length > FINAL_ASSISTANT_MESSAGE_CHAR_CAP
						? `${content.slice(0, FINAL_ASSISTANT_MESSAGE_CHAR_CAP)}\n[assistant result truncated]`
						: content;
				assistantParts.push(`[assistant]\n${bounded}`);
			}
		}
		if (assistantParts[0]) priorityParts.push(assistantParts[0]);
		const stop = classifyDelegatedStop({
			assistantText: finalAssistantContent,
			structuredStopReason,
			verifyCommand: input.verifyCommand ?? null,
		});

		for (const artifact of artifactRows.slice(0, 8)) {
			const artifactLabel = artifact.name.trim()
				? artifact.name.trim()
				: (artifact.kind ?? "artifact");
			priorityParts.push(`[artifact:${artifactLabel}]\nid=${artifact.id}`);
		}

		const toolParts: string[] = [];
		// eventRows are DESC-ordered: newest evidence first. Bound each payload so
		// one discovery catalog cannot consume the entire synthesis transcript.
		for (const row of eventRows) {
			if (row.kind === "tool.completed") {
				const payload = nonNullRecord(row.payload);
				const name = typeof payload?.name === "string" ? payload.name : "tool";
				const data = payload?.data ?? payload?.result;
				if (data !== undefined && data !== null) {
					// A stored billing tool result has its source on the event,
					// even if the payload only holds unlabelled numbers.
					if (toolReturnsBillingFigures(name)) {
						toolParts.push(`[tool:${name}]\n[see ${BILLING_FIGURES_PATH}]`);
						continue;
					}
					const dataStr =
						typeof data === "string" ? data : JSON.stringify(data);
					if (dataStr && !isToolErrorString(dataStr)) {
						const bounded =
							dataStr.length > 4_096
								? `${dataStr.slice(0, 4_096)}\n[tool result truncated]`
								: dataStr;
						toolParts.push(`[tool:${name}]\n${bounded}`);
					}
				}
			}
		}
		for (const priorAssistant of assistantParts.slice(1)) {
			toolParts.push(priorAssistant);
		}
		const selected: string[] = [];
		let used = 0;
		for (const part of [...priorityParts, ...toolParts]) {
			const separator = selected.length > 0 ? 2 : 0;
			if (used + separator + part.length > DELEGATION_RESULT_CHAR_BUDGET) {
				continue;
			}
			selected.push(part);
			used += separator + part.length;
		}
		return {
			transcript: selected.length > 0 ? selected.join("\n\n") : null,
			answer: finalAssistantContent && publicWorkText(finalAssistantContent),
			liveness,
			stopReason,
			stop,
			declaredOutcome: declaredDelegationOutcome(finalAssistantContent),
			readAvailable: eventReadAvailable,
		};
	} catch (error) {
		console.warn("[kernelRuntime] readChildRunResultAndLiveness failed", {
			exception: safeExceptionTopology(error),
			tediId: input.tediId,
			runId: input.runId,
		});
		// Failed observation supplies neither a task declaration nor execution telemetry.
		return {
			transcript: null,
			answer: null,
			liveness: null,
			stopReason: null,
			stop: null,
			declaredOutcome: null,
			readAvailable: false,
		};
	}
}

/**
 * Read ONLY the child's final assistant message (the latest `message.completed`
 * content). Non-LLM fallback for the delegation completion message when
 * synthesis is disabled or fails — the operator should see the tedi's own
 * closing answer, not a rolling activity preview. Fail-soft: null on error.
 */
export async function readChildRunFinalAssistantMessage(
	context: BaseContext,
	input: { tediId: string; runId: string; organizationId: string },
): Promise<string | null> {
	return (await readChildRunFinalAssistantResult(context, input)).content;
}

/** Read the final answer together with the explicitly bounded MCP UI projection. */
export async function readChildRunFinalAssistantResult(
	context: BaseContext,
	input: { tediId: string; runId: string; organizationId: string },
): Promise<ChildRunFinalAssistantResult> {
	const eventLimit = 120;
	const organizationId = input.organizationId ?? requireOrgId(context);
	try {
		const { eventRows, observedRunIds } = await readChildRunEvidenceRows(
			context,
			{
				tediId: input.tediId,
				runId: input.runId,
				organizationId,
				eventLimit,
				artifactLimit: 0,
				includeMappedWorkstationRun: input.runId.includes(":workstation:"),
			},
		);
		let ownKeyFallback = ownKeyFallbackFromEvents(eventRows);
		// A key fails early in a run, so a long run's window no longer has it.
		if (!ownKeyFallback && eventRows.length >= eventLimit)
			ownKeyFallback = ownKeyFallbackFromEvents(
				await readChildRunRetryRows(context, {
					organizationId,
					tediId: input.tediId,
					runIds: observedRunIds,
				}).catch(() => []),
			);
		return {
			...childRunFinalAssistantResultFromEvents(eventRows),
			...(ownKeyFallback ? { ownKeyFallback } : {}),
		};
	} catch (error) {
		console.warn("[kernelRuntime] readChildRunFinalAssistantResult failed", {
			exception: safeExceptionTopology(error),
			tediId: input.tediId,
			runId: input.runId,
		});
		return { content: null, widgets: [] };
	}
}
