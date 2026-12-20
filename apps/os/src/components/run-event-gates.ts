import type { SkillWorkflowStep } from "@tedix/api-contract/schemas/skill-move-schemas";

/**
 * Every `waitForEvent` gate this run opened, newest evidence last, split by
 * whether the gate is still holding the run. `waiting` is the actionable set —
 * the governed approve/reject verbs only apply there — and `resolved` is the
 * durable record of event responses the run already received.
 */
export function partitionEventGates(steps: readonly SkillWorkflowStep[]): {
	waiting: SkillWorkflowStep[];
	resolved: SkillWorkflowStep[];
} {
	const waiting: SkillWorkflowStep[] = [];
	const resolved: SkillWorkflowStep[] = [];
	for (const step of steps) {
		if (step.kind !== "wait_for_event") continue;
		if (step.status === "waiting") waiting.push(step);
		else resolved.push(step);
	}
	return { waiting, resolved };
}

const EVENT_ENVELOPE_KEYS = new Set(["approvalId", "eventType", "type"]);

/**
 * One-line projection of the durable event evidence: the response payload the
 * gate resolved with, or the envelope fields when no payload was recorded.
 * Truncated hard — this renders inside a row, and evidence is not a viewer.
 */
export function summarizeEventEvidence(
	step: SkillWorkflowStep,
	maxLength = 160,
): string | null {
	const data = step.data;
	if (data == null) return null;
	if (typeof data === "string") return truncate(data, maxLength);
	if (typeof data !== "object") return truncate(String(data), maxLength);
	const record = data as Record<string, unknown>;
	const payload = record.payload ?? record.response ?? null;
	const subject =
		payload ??
		Object.fromEntries(
			Object.entries(record).filter(([key]) => !EVENT_ENVELOPE_KEYS.has(key)),
		);
	if (subject == null) return null;
	if (typeof subject === "object" && Object.keys(subject).length === 0) {
		return null;
	}
	try {
		return truncate(JSON.stringify(subject), maxLength);
	} catch {
		return null;
	}
}

function truncate(value: string, maxLength: number): string {
	return value.length > maxLength ? `${value.slice(0, maxLength)}…` : value;
}
