import { z } from "zod";
import {
	safeErrorClassification,
	safeExceptionTopology,
} from "../lib/safe-log-metadata";

import { coreDb } from "@tedix/db/core-store/scope";
import {
	getDueCommitmentWake,
	listDueCommitmentWakes,
	recordCommitmentWakesQueued,
	retainCommitmentWakeChanges,
	pruneCommitmentWakeReceipts,
} from "@tedix/db/queries/work-items/commitment-changes";

// Private queue messages cannot be submitted through the public automation schema.
const CommitmentWakeQueueSchema = z.discriminatedUnion("kind", [
	z.object({ kind: z.literal("commitment_wake"), id: z.string().min(1) }),
	z.object({
		kind: z.literal("commitment_wake_catchup"),
		scheduledTime: z.number().int().nonnegative(),
	}),
]);

export async function enqueueDueCommitmentWakes(
	env: CloudflareEnv,
	scheduledTime: number,
) {
	if (!env.AUTOMATION_EVENTS)
		throw new Error("Commitment wakes require the automation events queue");
	const db = coreDb(env);
	const now = new Date(Math.max(Date.now(), scheduledTime)).toISOString();
	const due = await listDueCommitmentWakes(db, now, env.ENVIRONMENT);
	await env.AUTOMATION_EVENTS.sendBatch([
		...due.map(({ id }) => ({
			body: { kind: "commitment_wake", id },
			contentType: "json" as const,
		})),
		{
			body: { kind: "commitment_wake_catchup", scheduledTime },
			contentType: "json" as const,
		},
	]);
	// Queue acceptance precedes the resend lease. A crash can duplicate a message,
	// but cannot hide an unaccepted one. Rows remain until a delivery receipt.
	await recordCommitmentWakesQueued(
		db,
		due.map(({ id }) => id),
		now,
	);
	return { queued: due.length, catchupQueued: 1 };
}

/**
 * A busy commitment session rarely finishes within the milliseconds an
 * immediate redelivery takes, and each check reads every runtime event store.
 */
export const COMMITMENT_BUSY_RETRY_SECONDS = 60;

export async function handleCommitmentWakeMessage(
	env: CloudflareEnv,
	body: unknown,
): Promise<"ack" | "retry" | { retryDelaySeconds: number }> {
	const parsed = CommitmentWakeQueueSchema.safeParse(body);
	if (!parsed.success) return "ack";
	const db = coreDb(env);
	const { processCommitmentWakePage, CommitmentWakeStepError } =
		await import("../jobs/commitment-wakes");
	try {
		if (parsed.data.kind === "commitment_wake_catchup") {
			const counts = await processCommitmentWakePage(
				env,
				parsed.data.scheduledTime,
				{
					collect: (changes) => retainCommitmentWakeChanges(db, changes),
					maxPages: 1,
				},
			);
			console.log("commitment.wake.catchup", {
				scheduledTime: parsed.data.scheduledTime,
				...counts,
			});
			await pruneCommitmentWakeReceipts(
				db,
				new Date(Date.now() - 86_400_000).toISOString(),
			);
			return "ack";
		}
		const source = await getDueCommitmentWake(
			db,
			parsed.data.id,
			env.ENVIRONMENT,
		);
		if (!source) return "ack";
		const counts = await processCommitmentWakePage(env, Date.now(), { source });
		// More pages to read continue at once; a busy session waits.
		const outcome = counts.budgetExhausted
			? "retry"
			: counts.deferred
				? { retryDelaySeconds: COMMITMENT_BUSY_RETRY_SECONDS }
				: "ack";
		// Keep a 1% sample of acknowledgements without a dispatch or retry.
		if (
			counts.dispatched ||
			counts.retried ||
			outcome !== "ack" ||
			Math.random() < 0.01
		) {
			console.log("commitment.wake.receipt", {
				id: source.id,
				dueAt: source.dueAt,
				outcome: typeof outcome === "string" ? outcome : "retry_delayed",
				...counts,
			});
		}
		return outcome;
	} catch (error) {
		// The aggregate's cause is its first failure, so its topology only shows
		// a circular reference. Log the first failure's step and cause instead.
		const first = error instanceof AggregateError ? error.errors[0] : error;
		const cause =
			first instanceof CommitmentWakeStepError ? first.cause : first;
		console.warn("commitment.wake.failed", {
			...parsed.data,
			failures: error instanceof AggregateError ? error.errors.length : 1,
			step: first instanceof CommitmentWakeStepError ? first.step : undefined,
			cause: {
				...safeExceptionTopology(cause),
				...safeErrorClassification(cause),
			},
		});
		return "retry";
	}
}
