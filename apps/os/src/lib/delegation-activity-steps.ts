import { ownKeyFallbackOfRetry } from "@tedix/api-contract/schemas/model-fallback";
import { cleanActivityText, describeTool } from "./delegation-activity-labels";
import type {
	DelegationEvent,
	DelegationStep,
} from "./delegation-activity-types";

const NOTABLE_EVENTS: Record<string, string> = {
	"run.started": "Started",
	"step.retry": "Retried a step",
	"subagent.started": "Started a helper",
	"subagent.completed": "Helper finished",
	"subagent.failed": "Helper failed",
	"approval.requested": "Asked for approval",
	"approval.resolved": "Approval answered",
	"context.compacted": "Compacted its notes",
	"skill.used": "Used a skill",
	"workstation.exec.completed": "Ran a command",
	"workstation.exec.failed": "A command failed",
};

const FAILED_KINDS = new Set([
	"subagent.failed",
	"workstation.exec.failed",
	"skill.failed",
]);

/**
 * Folds delegated events into ordered steps: one row per tool call (start and
 * end merged, duration when both are known), plus the few non-tool events a
 * person can act on. Out-of-order and re-delivered events are safe.
 */
export function delegationSteps(
	events: readonly DelegationEvent[],
): DelegationStep[] {
	const sorted = [...events].sort(
		(a, b) => (Date.parse(a.createdAt) || 0) - (Date.parse(b.createdAt) || 0),
	);
	const tools = new Map<string, DelegationStep & { endedAt: string | null }>();
	const steps: (DelegationStep & { endedAt?: string | null })[] = [];
	const reason = (payload: Record<string, unknown>) =>
		cleanActivityText(payload.error) ??
		cleanActivityText(payload.message) ??
		cleanActivityText(payload.reason);
	const seen = new Set<string>();
	const started = new Set<string>();
	const latency = new Map<string, number>();
	for (const event of sorted) {
		if (seen.has(event.id)) continue;
		seen.add(event.id);
		const payload = event.payload ?? {};
		if (event.kind.startsWith("tool.")) {
			const callId =
				event.toolCallId ??
				cleanActivityText(payload.toolCallId) ??
				// Delegated tool events carry the call only in their id:
				// `<run>:<call>.started` / `.completed` / `.failed`.
				event.id.replace(/\.(started|completed|failed)$/, "");
			let step = tools.get(callId);
			if (!step) {
				step = {
					id: callId,
					label: "Tool action",
					detail: null,
					status: "running",
					startedAt: event.createdAt,
					durationMs: null,
					attempts: 1,
					retries: 0,
					failureReason: null,
					endedAt: null,
				};
				tools.set(callId, step);
				steps.push(step);
			}
			const name =
				cleanActivityText(payload.name) ?? cleanActivityText(payload.toolName);
			if (name) step.detail = name;
			if (event.kind === "tool.started") {
				step.startedAt = event.createdAt;
				started.add(callId);
			} else if (
				event.kind === "tool.completed" ||
				event.kind === "tool.failed"
			) {
				step.status = event.kind === "tool.completed" ? "completed" : "failed";
				step.failureReason = step.status === "failed" ? reason(payload) : null;
				step.endedAt = event.createdAt;
				// The runtime's own measure beats our clock difference.
				if (typeof payload.latencyMs === "number" && payload.latencyMs >= 0)
					latency.set(callId, payload.latencyMs);
			}
			const start = started.has(callId) ? Date.parse(step.startedAt) : NaN;
			const end = step.endedAt ? Date.parse(step.endedAt) : NaN;
			step.durationMs =
				latency.get(callId) ?? (end >= start ? end - start : null);
			continue;
		}
		if (event.kind === "artifact.created") {
			const name =
				cleanActivityText(payload.name) ?? cleanActivityText(payload.title);
			steps.push({
				id: event.id,
				label: name ? `Saved ${name}` : "Saved a file",
				detail: null,
				status: "completed",
				startedAt: event.createdAt,
				durationMs: null,
				attempts: 1,
				retries: 0,
				failureReason: null,
			});
			continue;
		}
		const label =
			event.kind === "step.retry" && ownKeyFallbackOfRetry(payload)
				? "Moved from your own key to Tedix credits"
				: NOTABLE_EVENTS[event.kind];
		if (!label) continue;
		const failed = FAILED_KINDS.has(event.kind);
		steps.push({
			id: event.id,
			label,
			detail: null,
			status: failed ? "failed" : "completed",
			startedAt: event.createdAt,
			durationMs: null,
			attempts: 1,
			retries: 0,
			failureReason: failed ? reason(payload) : null,
		});
	}
	// Consecutive calls of one tool read as one row: a retry after a failure
	// says so, repeated successes just count.
	const folded: DelegationStep[] = [];
	for (const { endedAt: _endedAt, ...step } of steps) {
		// A step still running reads in the present ("Reading a web page").
		if (step.detail)
			step.label = describeTool(step.detail)[
				step.status === "running" ? "now" : "past"
			];
		const prev = folded[folded.length - 1];
		if (!prev || !prev.detail || prev.detail !== step.detail) {
			folded.push(step);
			continue;
		}
		prev.attempts += 1;
		if (prev.status === "failed") prev.retries += 1;
		prev.status = step.status;
		prev.label = step.label;
		prev.failureReason = step.failureReason;
		prev.durationMs =
			prev.durationMs == null && step.durationMs == null
				? null
				: (prev.durationMs ?? 0) + (step.durationMs ?? 0);
	}
	return folded;
}
