/**
 * Kernel — runtime run rows: build and insert `kernel_runtime_runs` rows, admit
 * the submission ledger entry for a run, and resolve a platform wake's push
 * recipient. This module must NOT import kernel-runtime.ts (the router imports
 * it; a value import back would create a cycle).
 */

import type { TediRunStatus } from "@tedix/api-contract/schemas/cognitive-runtime-enums";
import { listKernelRuntimeRuns } from "@tedix/db/queries/kernel-run-reads";
import {
	insertKernelRuntimeRunIfAbsent,
	type NewKernelRuntimeRun,
} from "@tedix/db/queries/kernel-runtime-runs";
import type { RuntimeSubmission } from "@tedix/db/queries/runtime-submissions/read-models";
import { toJsonRecord } from "@tedix/db/utils/json";
import { recordKernelSubmissionStarted } from "../../../kernel/runtime-submission-bridge";
import type { BaseContext } from "../../orpc";
import type { KernelRuntimeEventInsertInput } from "./kernel-event-rows";
import { KERNEL_RUNTIME_BACKEND } from "../../../kernel/kernel-runtime-backend";
import { homeRunProgress, nowIso } from "./runtime-shared";

export interface KernelRuntimeRunInsertInput {
	id: string;
	organizationId: string;
	conversationId: string;
	status: TediRunStatus;
	inputMessageId?: string;
	outputMessageId?: string;
	delegatedTediId?: string;
	childRunId?: string;
	childConversationId?: string | null;
	progress?: ReturnType<typeof homeRunProgress>;
	metadata?: Record<string, unknown>;
	runtimeMetadata?: Record<string, unknown>;
	startedAt?: string;
	completedAt?: string | null;
	createdAt?: string;
	updatedAt?: string;
}

/** The persistable row for one kernel runtime run input. */
export function buildKernelRuntimeRunRow(
	input: KernelRuntimeRunInsertInput,
): NewKernelRuntimeRun {
	const createdAt = input.createdAt ?? nowIso();
	const progress =
		input.progress ??
		homeRunProgress({
			eventCount: 0,
			status: input.status,
		});
	return {
		id: input.id,
		organizationId: input.organizationId,
		conversationId: input.conversationId,
		status: input.status,
		inputMessageId: input.inputMessageId,
		outputMessageId: input.outputMessageId,
		delegatedTediId: input.delegatedTediId,
		childRunId: input.childRunId,
		childConversationId: input.childConversationId ?? undefined,
		progressValue: progress.current,
		progressLabel: progress.label,
		progressDetail: progress.detail,
		runtimeBackend: KERNEL_RUNTIME_BACKEND,
		runtimeExternalId: input.id,
		runtimeMetadata:
			input.runtimeMetadata === undefined
				? undefined
				: toJsonRecord(input.runtimeMetadata),
		metadata:
			input.metadata === undefined ? undefined : toJsonRecord(input.metadata),
		startedAt: input.startedAt ?? createdAt,
		completedAt: input.completedAt ?? undefined,
		createdAt,
		updatedAt: input.updatedAt ?? input.completedAt ?? createdAt,
	};
}

/**
 * Durable submission ledger: admit + open the first attempt for this kernel
 * run. Idempotent (deterministic submission id), additive, never throws.
 * Awaited, never offloaded: this row is what the crash sweep reconciles
 * from, so admitting it on a background task made the recovery plane
 * conditional on the same isolate that the failure kills: an eviction would
 * take the dispatch and its admission together, leaving the sweep nothing
 * to recover. The cost is one D1 write on the run-insert receipt; `.catch`
 * keeps a ledger fault from failing the run.
 */
export async function admitKernelRunSubmission(
	context: BaseContext,
	input: KernelRuntimeRunInsertInput,
	admitted?: RuntimeSubmission,
): Promise<void> {
	await recordKernelSubmissionStarted(context.db, {
		runId: input.id,
		organizationId: input.organizationId,
		conversationId: input.conversationId,
		idempotencyKey:
			typeof input.metadata?.idempotencyKey === "string"
				? input.metadata.idempotencyKey
				: input.id,
		delegatedTediId: input.delegatedTediId ?? null,
		createdAt: input.createdAt ?? nowIso(),
		admitted,
	}).catch(() => {});
}

export async function insertKernelRuntimeRun(
	context: BaseContext,
	input: KernelRuntimeRunInsertInput,
): Promise<void> {
	await insertKernelRuntimeRunIfAbsent(
		context.db,
		buildKernelRuntimeRunRow(input),
	);
	await admitKernelRunSubmission(context, input);
}

/** Input of `persistKernelTurnStart`. */
export interface KernelTurnStartInput {
	run: KernelRuntimeRunInsertInput;
	/**
	 * `message.received` first, `run.started` second. The second's
	 * `causeEventId` is the first's id on a first delivery.
	 */
	events: readonly [
		received: KernelRuntimeEventInsertInput,
		started: Omit<KernelRuntimeEventInsertInput, "causeEventId">,
	];
	/**
	 * The `run.started` cause of a previously persisted delivery of this turn
	 * (`existingRunStartedCause`): `undefined` for a first delivery, otherwise
	 * the stored cause. A replay skips the conversation-index bump so it is
	 * never double-counted.
	 */
	priorCause: string | null | undefined;
	/** The submission `claimKernelExecutionPolicy` already admitted for this run. */
	submission?: RuntimeSubmission;
}

/**
 * A tedi woken by the platform (an event it followed, a finished command)
 * answers the person who last wrote in this conversation, so that answer
 * notifies them like a reply to their own message.
 */
export async function platformWakeRecipient(
	context: BaseContext,
	input: KernelTurnStartInput,
) {
	const metadata = input.events[0].payload?.metadata as
		| Record<string, unknown>
		| undefined;
	if (context.authType !== "service-binding" || metadata?.source !== "platform")
		return null;
	const earlier = await listKernelRuntimeRuns(context.db, {
		organizationId: input.run.organizationId,
		conversationId: input.run.conversationId,
		orderBy: "created",
		limit: 20,
	});
	for (const run of earlier) {
		const stamp = run.metadata?.pushRecipient;
		if (
			stamp &&
			typeof stamp === "object" &&
			!Array.isArray(stamp) &&
			stamp.personStarted === true &&
			typeof stamp.descopeUserId === "string"
		)
			return {
				descopeUserId: stamp.descopeUserId,
				personStarted: true,
				platformWake: true,
			};
	}
	return null;
}
