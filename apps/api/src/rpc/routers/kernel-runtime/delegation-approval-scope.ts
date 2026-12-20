import type { RuntimeStreamReadOutput } from "@tedix/api-contract/schemas/runtime-submissions";
import type { KernelRuntimeRun } from "@tedix/db/queries/kernel-runtime-runs";
import type { KernelRuntimeEvent } from "@tedix/db/schema/runtime-event-ledgers";
import { createError, ErrorCodes } from "../../orpc";
import { nonNullRecord, stringFromPayload } from "../kernel/runtime-shared";
import { approvedExecutionWorkOrder } from "./delegation-work-order";

export function refused(message: string): never {
	throw createError(
		ErrorCodes.CONFLICT,
		`Recorded approval cannot continue: ${message}`,
	);
}

export function canonical(value: unknown): string {
	if (
		value === null ||
		typeof value === "string" ||
		typeof value === "boolean" ||
		(typeof value === "number" && Number.isFinite(value))
	)
		return JSON.stringify(value);
	if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
	const record = nonNullRecord(value);
	if (!record) return refused("approval scope is not JSON");
	return `{${Object.keys(record)
		.sort()
		.map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`)
		.join(",")}}`;
}

/** All candidate bindings are server-retained; conflicting historical bindings never select a new Work. */
function savedWorkItemId(run: KernelRuntimeRun): string {
	const metadata = nonNullRecord(run.metadata);
	const savedRuntime = nonNullRecord(
		nonNullRecord(metadata?.redriveInput)?.runtimeMetadata,
	);
	const values = [
		metadata?.workItemId,
		nonNullRecord(run.runtimeMetadata)?.workItemId,
		savedRuntime?.workItemId,
	];
	const ids = values.filter((value) => value !== undefined && value !== null);
	if (
		ids.length === 0 ||
		ids.some((value) => typeof value !== "string" || value.length === 0) ||
		new Set(ids).size !== 1
	)
		return refused("saved Work binding is missing or ambiguous");
	return ids[0] as string;
}

export function recordedDelegationApprovalScope(
	run: KernelRuntimeRun,
	event: KernelRuntimeEvent,
	now: string,
) {
	const metadata = nonNullRecord(run.metadata);
	const delegation = nonNullRecord(metadata?.homeDelegation);
	const draft = nonNullRecord(delegation?.workOrder);
	const decision = nonNullRecord(delegation?.decision);
	const payload = nonNullRecord(event.payload);
	const approved = nonNullRecord(payload?.delegationWorkOrder);
	const producer = nonNullRecord(event.runtimeMetadata);
	const targetTediId = stringFromPayload(draft?.targetTediId);
	const actor = nonNullRecord(payload?.resolvedBy);
	if (
		!delegation ||
		!draft ||
		!targetTediId ||
		decision?.mode !== "needs_approval"
	)
		return refused("the original delegation hold is unavailable");
	if (
		event.organizationId !== run.organizationId ||
		event.runId !== run.id ||
		event.conversationId !== run.conversationId ||
		event.delegatedTediId !== targetTediId ||
		event.kind !== "approval.resolved"
	)
		return refused("receipt belongs to another delegation");
	if (
		event.id !==
		[
			"home",
			run.organizationId,
			"event",
			"delegation.approval.resolved",
			run.conversationId,
			run.id,
			event.createdAt,
		].join(":")
	)
		return refused("receipt identity is not canonical");
	if (
		producer?.source !== "kernelRuntime.respondApproval" ||
		producer.dispatch !== "home-delegation-approved" ||
		payload?.status !== "approved" ||
		approved?.status !== "approved"
	)
		return refused("receipt is not an approved operator delegation");
	// Operator resolutions record no resolvedBy. Preserve that NULL; never invent a user identity.
	if (
		payload.resolvedBy !== null &&
		payload.resolvedBy !== undefined &&
		(!actor ||
			actor.type !== "user" ||
			typeof actor.id !== "string" ||
			actor.id.length === 0)
	)
		return refused("receipt is not an operator decision");
	const expiresAt =
		typeof delegation.expiresAt === "string"
			? Date.parse(delegation.expiresAt)
			: NaN;
	if (!Number.isFinite(expiresAt) || expiresAt <= Date.parse(now))
		return refused("the original approval hold expired");
	const expected = nonNullRecord(metadata?.homeDelegationResume)
		? { ...draft, status: "approved" }
		: approvedExecutionWorkOrder({
				delegation,
				workOrder: { ...draft, status: "approved" },
				note:
					typeof payload.resolution === "string"
						? payload.resolution
						: undefined,
			});
	const expectedJson = canonical(expected);
	if (
		new TextEncoder().encode(expectedJson).byteLength > 256 * 1024 ||
		expectedJson !== canonical(approved)
	)
		return refused("the approved work order changed");
	return {
		workItemId: savedWorkItemId(run),
		targetTediId,
		workOrder: approved!,
		resolvedBy: payload.resolvedBy ?? null,
		scope: expectedJson,
	};
}

export async function delegationApprovalScopeDigest(input: {
	organizationId: string;
	runId: string;
	conversationId: string;
	targetTediId: string;
	workItemId: string | null;
	workOrder: Record<string, unknown>;
}) {
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(canonical(input)),
	);
	return Array.from(new Uint8Array(digest), (byte) =>
		byte.toString(16).padStart(2, "0"),
	).join("");
}

export async function delegationApprovalEventSetDigest(input: {
	events: Array<KernelRuntimeEvent | RuntimeStreamReadOutput["events"][number]>;
	originalExpiresAt: string;
}) {
	// Hash the JSON-visible readRunEvents receipt, never hidden producer fields.
	// The separate retained proof still fences every raw event column in D1.
	const events = input.events.map((event) => ({
		id: event.id,
		kind: event.kind,
		conversationId: event.conversationId ?? undefined,
		runId: event.runId ?? undefined,
		messageId: event.messageId ?? undefined,
		causeEventId: event.causeEventId ?? undefined,
		toolCallId: ("toolCallId" in event ? event.toolCallId : null) ?? undefined,
		approvalRequestId:
			("approvalRequestId" in event ? event.approvalRequestId : null) ??
			undefined,
		artifactId: ("artifactId" in event ? event.artifactId : null) ?? undefined,
		sequence: event.sequence ?? undefined,
		delta: event.delta ?? undefined,
		payload: event.payload ?? undefined,
		createdAt: event.createdAt,
	}));
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(
			canonical(
				JSON.parse(
					JSON.stringify({
						originalExpiresAt: input.originalExpiresAt,
						events,
					}),
				),
			),
		),
	);
	return Array.from(new Uint8Array(digest), (byte) =>
		byte.toString(16).padStart(2, "0"),
	).join("");
}
