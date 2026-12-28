import { type KernelRuntimeRun } from "@tedix/db/queries/kernel-runtime-runs";
import {
	isTerminalHomeRunStatus,
	nonNullRecord,
} from "../kernel/runtime-shared";
import { optionalString } from "@tedix/worker-kit/text";

export function kernelDelegationRecommendationFromRun(
	run: KernelRuntimeRun,
	/** `deferred` reads a capacity-deferred delegation instead of an approval hold. */
	mode: "needs_approval" | "deferred" = "needs_approval",
): {
	delegation: Record<string, unknown>;
	metadata: Record<string, unknown>;
	targetTediId: string;
	workOrder: Record<string, unknown>;
} | null {
	if (isTerminalHomeRunStatus(run.status)) return null;
	const metadata = nonNullRecord(run.metadata) ?? {};
	const delegation = nonNullRecord(metadata.homeDelegation);
	const decision = nonNullRecord(delegation?.decision);
	const workOrder = nonNullRecord(delegation?.workOrder);
	if (!delegation || !decision || !workOrder) return null;
	if (optionalString(decision.mode) !== mode) return null;
	const targetTediId = optionalString(workOrder.targetTediId);
	if (!targetTediId) return null;
	return {
		delegation,
		metadata,
		targetTediId,
		workOrder,
	};
}

export const OPERATOR_HELD_DISPATCH_REASON =
	"operator explicitly held dispatch for approval";

export function clampWorkOrderText(value: string, maxLength: number): string {
	if (value.length <= maxLength) return value;
	return `${value.slice(0, Math.max(0, maxLength - 3))}...`;
}

export function workOrderStringArray(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	return value.filter((item): item is string => typeof item === "string");
}

export function approvalHeldDelegation(
	delegation: Record<string, unknown>,
): boolean {
	const decision = nonNullRecord(delegation.decision);
	return optionalString(decision?.reason) === OPERATOR_HELD_DISPATCH_REASON;
}

export function approvedExecutionWorkOrder(input: {
	delegation: Record<string, unknown>;
	note?: string;
	workOrder: Record<string, unknown>;
}): Record<string, unknown> {
	if (!approvalHeldDelegation(input.delegation)) return input.workOrder;
	const originalSource =
		optionalString(input.workOrder.sourceContent) ??
		"Original request was not available.";
	const targetLabel =
		optionalString(input.workOrder.targetTediLabel) ?? "the target tedi";
	const note = input.note?.trim();
	const existingBoundaries = workOrderStringArray(input.workOrder.boundaries);
	const boundaries = [
		"Approval has already been granted for this delegation; execute the approved task now instead of creating another approval gate.",
		"Respect the original request's mutation limits exactly.",
		"Do not create a candidate Work Item unless the approved task explicitly asks for another tracking item.",
		...existingBoundaries,
	];
	return {
		...input.workOrder,
		objective: clampWorkOrderText(
			[
				`The operator approved this previously parked delegation to ${targetLabel}.`,
				"Execute the intended delegated task now.",
				"Do not create another approval gate, candidate Work Item, or parked handoff.",
				"Use the original request only for task scope and boundaries.",
				"",
				"Original request:",
				originalSource,
			].join("\n"),
			1600,
		),
		outputContract: clampWorkOrderText(
			[
				"Return the completed delegated task result with concrete evidence and file/tool references.",
				"If the original request names an intended task, satisfy that task now.",
				"Do not report that the task is merely parked or awaiting another approval.",
			].join(" "),
			800,
		),
		sourceContent: [
			"Approved Home delegation.",
			note ? `Approval note: ${note}` : null,
			"Execute the intended delegated task from the original request now; do not park another approval or Work Item.",
			"",
			"Original request:",
			originalSource,
		]
			.filter(Boolean)
			.join("\n"),
		boundaries: [...new Set(boundaries)].slice(0, 8),
	};
}
