/** In-place crash requeue for tedi submissions that failed before any side effect. */

import { safeExceptionTopology } from "../lib/safe-log-metadata";
import type { DbClient } from "@tedix/db/client";
import { getTediSubmissionInputEvent } from "@tedix/db/queries/runtime-submission-bridge";
import { startAttempt } from "@tedix/db/queries/runtime-submissions/attempts";
import type { RuntimeSubmission } from "@tedix/db/queries/runtime-submissions/read-models";
import { settleTediSubmission } from "./runtime-submission-bridge";

/** Attachment shape re-injectable through the tedi runtime inject route. */
export interface TediRequeueMessageAttachment {
	content: string;
	fileName: string;
	mimeType: string;
	type: "audio" | "file" | "image";
}

export interface TediRequeueDeps {
	/** Not org-scoped (getTediById); the executor verifies ownership itself. */
	loadTedi: (
		tediId: string,
	) => Promise<
		{ id: string; organizationId: string; slug: string | null } | undefined
	>;
	inject: (args: {
		tedi: { slug: string | null };
		message: string;
		session: string;
		attachments?: TediRequeueMessageAttachment[];
		clientRequestId: string;
		metadata?: Record<string, unknown>;
	}) => Promise<{ success: boolean; error?: string }>;
}

export type TediRequeueOutcome =
	| "requeued"
	| "lost_latch"
	| "aborted"
	| "budget_spent"
	| "input_missing"
	| "inject_failed"
	| "tedi_missing";

/** Re-injectable attachments from the durable `message.received` payload. */
function requeueAttachmentsFromPayload(
	value: unknown,
): TediRequeueMessageAttachment[] {
	if (!Array.isArray(value)) return [];
	const attachments: TediRequeueMessageAttachment[] = [];
	for (const entry of value) {
		if (!entry || typeof entry !== "object") continue;
		const record = entry as Record<string, unknown>;
		if (
			typeof record.content !== "string" ||
			typeof record.mimeType !== "string"
		) {
			continue;
		}
		attachments.push({
			content: record.content,
			fileName:
				typeof record.fileName === "string" ? record.fileName : "attachment",
			mimeType: record.mimeType,
			type:
				record.type === "audio" || record.type === "image"
					? record.type
					: "file",
		});
	}
	return attachments;
}

/**
 * In-place crash requeue for a tedi submission that provably crashed before any
 * side effect (the `"requeue"` decision from `decideTediSubmissionRecovery`):
 * append a `recovered` attempt (the CAS latch) and re-inject the original input
 * under the same clientRequestId. The row stays `"running"` — the re-run's own
 * terminal event settles it at the cognitive-runtime choke point.
 *
 * Safety stack (in order):
 *  - abort pre-flight: a durable operator abort beats requeue → settle canceled;
 *  - attempt-insert latch: racing executors compute the same attemptNo, exactly
 *    one insert wins the (submissionId, attemptNo) unique index; the loser
 *    injects nothing;
 *  - same-clientRequestId re-inject: the runtime derives the same deterministic
 *    runId, so its settled/in-flight dedupe makes redelivery at-most-once even
 *    if the crash diagnosis was wrong, and the re-run lands on this
 *    submission's own event chain (no forked transcript);
 *  - terminal branches settle through the exactly-once fence, pinning the
 *    attempt they observed/created so a stale racer cannot mis-attribute.
 *
 * Fail-soft: never throws into the sweep.
 */
export async function requeueTediSubmissionInPlace(
	db: DbClient,
	deps: TediRequeueDeps,
	args: { submission: RuntimeSubmission; organizationId: string },
): Promise<{ requeued: boolean; reason: TediRequeueOutcome }> {
	const { submission } = args;
	const runId = submission.runId ?? "";
	try {
		// Durable operator abort beats requeue (completed → abort → budget → timeout).
		if (submission.abortRequestedAt != null) {
			await settleTediSubmission(db, {
				runId,
				organizationId: args.organizationId,
				outcome: "canceled",
				attemptId: submission.currentAttemptId,
				error: "operator abort honored at recovery",
			});
			return { requeued: false, reason: "aborted" };
		}
		// Durable budget re-check — defense-in-depth: the decision function already
		// gates this; a spent row is left for the next sweep's "failed" decision.
		if ((submission.attemptCount ?? 0) >= (submission.maxRetry ?? 10)) {
			return { requeued: false, reason: "budget_spent" };
		}
		// The re-inject key is the runId's turn key: `{tediId}:mcp:{turnKey}`.
		// Re-injecting it reproduces the same deterministic runId (sanitize is
		// idempotent), so all re-run events land on this same submission.
		const clientRequestId = runId.split(":")[2];
		// The original input is durably persisted in the run's own event chain
		// (`message.received`, written before dispatch acked).
		const inputEvent =
			submission.tediId && clientRequestId
				? await getTediSubmissionInputEvent(db, {
						organizationId: args.organizationId,
						tediId: submission.tediId,
						runId,
					})
				: undefined;
		const payload = (inputEvent?.payload ?? null) as Record<
			string,
			unknown
		> | null;
		const message =
			typeof payload?.content === "string" ? payload.content : null;
		if (!inputEvent || !payload || message === null || !clientRequestId) {
			await settleTediSubmission(db, {
				runId,
				organizationId: args.organizationId,
				outcome: "failed",
				attemptId: submission.currentAttemptId,
				error:
					"requeue input unavailable — no durable message.received for this run",
			});
			return { requeued: false, reason: "input_missing" };
		}
		const tedi = await deps.loadTedi(submission.tediId ?? "");
		// getTediById is not org-scoped — verify ownership explicitly.
		if (!tedi || tedi.organizationId !== args.organizationId) {
			await settleTediSubmission(db, {
				runId,
				organizationId: args.organizationId,
				outcome: "failed",
				attemptId: submission.currentAttemptId,
				error: "requeue target tedi missing or not owned by this organization",
			});
			return { requeued: false, reason: "tedi_missing" };
		}
		// CAS latch: exactly one executor per observed attemptCount appends the
		// recovered attempt; the loser must inject nothing and touch nothing else.
		const { attempt } = await startAttempt(db, {
			submissionId: submission.id,
			organizationId: args.organizationId,
			recovered: true,
			metadata: {
				kind: "crash_requeue",
				requeuedFromAttemptId: submission.currentAttemptId,
				requeuedAt: new Date().toISOString(),
			},
		});
		if (!attempt) return { requeued: false, reason: "lost_latch" };
		// Ledger conversationId is `{slug||tediId}:{sessionKey}` — strip the prefix
		// to recover the runtime session key.
		const ledgerPrefix = `${tedi.slug || tedi.id}:`;
		const conversationId = inputEvent.conversationId ?? "";
		const session = conversationId.startsWith(ledgerPrefix)
			? conversationId.slice(ledgerPrefix.length)
			: conversationId;
		const attachments = requeueAttachmentsFromPayload(payload.attachments);
		const metadata =
			payload.metadata && typeof payload.metadata === "object"
				? (payload.metadata as Record<string, unknown>)
				: undefined;
		let injected: { success: boolean; error?: string };
		try {
			injected = await deps.inject({
				tedi: { slug: tedi.slug },
				message,
				session,
				...(attachments.length ? { attachments } : {}),
				clientRequestId,
				...(metadata ? { metadata } : {}),
			});
		} catch (error) {
			injected = {
				success: false,
				error: error instanceof Error ? error.message : String(error),
			};
		}
		if (!injected.success) {
			await settleTediSubmission(db, {
				runId,
				organizationId: args.organizationId,
				outcome: "failed",
				attemptId: attempt.id,
				error: injected.error ?? "requeue inject rejected by tedi gateway",
			});
			return { requeued: false, reason: "inject_failed" };
		}
		// Success: the row stays running under the fresh recovered attempt.
		return { requeued: true, reason: "requeued" };
	} catch (error) {
		console.warn("[tedi] submission requeue failed", {
			runId,
			exception: safeExceptionTopology(error),
		});
		return { requeued: false, reason: "inject_failed" };
	}
}
