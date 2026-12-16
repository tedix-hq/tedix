import { z } from "zod";
import {
	safeErrorClassification,
	safeExceptionTopology,
} from "../lib/safe-log-metadata";

import { coreDb } from "@tedix/db/core-store/scope";
import { type CommitmentChange } from "@tedix/db/queries/work-items/commitment-changes";
import {
	coalesceCommitmentSessionWake,
	getDueCommitmentWake,
	isCommitmentSessionWake,
	listDueCommitmentWakes,
	recordCommitmentWakeProgress,
	recordCommitmentWakesQueued,
	retainCommitmentWakeChanges,
	pruneCommitmentWakeReceipts,
} from "@tedix/db/queries/work-items/commitment-wakes";
import { PlatformCronPathError } from "../jobs/platform-cron-receipts";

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
	const wakeIds = due.map(({ id }) => id);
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
	if (wakeIds.length) console.log("commitment.wake.queued", { wakeIds });
	// Queue acceptance precedes the resend lease. A crash can duplicate a message,
	// but cannot hide an unaccepted one. Rows remain until a delivery receipt.
	await recordCommitmentWakesQueued(db, wakeIds, now);
	return { queued: due.length, catchupQueued: 1 };
}

export async function handleCommitmentWakeMessage(
	env: CloudflareEnv,
	body: unknown,
): Promise<"ack" | "retry"> {
	const parsed = CommitmentWakeQueueSchema.safeParse(body);
	if (!parsed.success) return "ack";
	const db = coreDb(env);
	const {
		processCommitmentWakePage,
		CommitmentWakeStepError,
		MAX_WAKE_AGE_MS,
	} = await import("../jobs/commitment-wakes");
	function logFailure(error: unknown) {
		// The aggregate's cause is its first failure, so log that step and cause.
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
	}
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
		const busy: CommitmentChange[] = [];
		const counts = await processCommitmentWakePage(env, Date.now(), {
			source,
			onBusy: (first) => busy.push(first),
		}).catch((error: unknown) => {
			if (!(error instanceof PlatformCronPathError) || !error.counts.deferred)
				throw error;
			logFailure(error);
			return error.counts;
		});
		const receipt = { id: source.id, dueAt: source.dueAt, ...counts };
		if (counts.deferred) {
			const now = Date.now();
			// A session wake is already the one pending row for that session.
			if (
				!isCommitmentSessionWake(source) &&
				now - Date.parse(source.dueAt) >= MAX_WAKE_AGE_MS
			) {
				// A busy tedi still owes its Work events: fold them into its session wake.
				const coalesced = source.sourceKind === "work_event" ? busy : [];
				for (const change of coalesced)
					await coalesceCommitmentSessionWake(db, {
						orgId: change.orgId,
						tediId: change.tediId,
						changedAt: change.changedAt,
						now: new Date(now).toISOString(),
					});
				const expired = await recordCommitmentWakeProgress(
					db,
					source,
					null,
					new Date(now).toISOString(),
				);
				if (!expired) return "retry";
				console.log("commitment.wake.receipt", {
					...receipt,
					...(coalesced.length < counts.deferred
						? { outcome: "expired", reason: "max_age_after_deferral" }
						: { outcome: "coalesced", reason: "session_busy_past_max_age" }),
					coalescedSessions: coalesced.length,
				});
			} else {
				console.log("commitment.wake.receipt", {
					...receipt,
					outcome: "deferred",
					distinctDeferredWakes: 1,
				});
			}
			// Leave the outbox row pending on deferral. Its resend lease already
			// schedules the next check, so a queue retry would only duplicate it.
			return "ack";
		}
		if (counts.budgetExhausted) return "retry";
		if (counts.completed) {
			console.log("commitment.wake.receipt", {
				...receipt,
				outcome: "ack",
			});
		}
		return "ack";
	} catch (error) {
		logFailure(error);
		return "retry";
	}
}
