import { isRecord } from "@tedix/api-contract/utils/is-record";
import { existsSync } from "node:fs";
import { BOOTSTRAP_AWAITING_APPROVAL } from "./external-agent-gateway";
import {
	isNotBeforeDeferral,
	isSharedDeferral,
	savedAdmissionReasons,
} from "./lane-deferrals";
import type { assignedExecutor } from "./lane-dispatch-assignment";
import { cancelledWithoutVerdict } from "./lane-dispatch-attempts";
import type { pollWorkReads } from "./lane-dispatch-gateway";
import type { DispatchItem, QueueReadiness } from "./lane-dispatch-projection";
import { alive } from "./lane-processes";
import { isMissingAgentSession } from "./lease-renewer";
import { readReceipt } from "./lane-receipt-io";
import type { Receipt } from "./lane-receipts";
import {
	hasRetiredQuestion,
	hasSettledOutcome,
	nativePreparationTimedOut,
} from "./lane-retry-state";
import { RunnerIdentityApprovalError } from "./runner-identity-approval-error";
import type {
	DeferAdmissionRead,
	ObserveAdmissionSkip,
	TickAdmissionHost,
} from "./tick-admission-host";
import { UUID_RE } from "./work-identity";

/** How long one readiness answer stands for a run whose session is gone. */
const MISSING_SESSION_RECHECK_MS = 30 * 60_000;

export type MissingSessionReads = Map<
	string,
	{ until: number; readiness?: QueueReadiness }
>;

/**
 * Readiness for a retained run, read under its own session. A session the
 * local store dropped never comes back while the run waits, so its readiness
 * then comes from the runner's own read and stands for a while. Admission
 * starts a fresh session and reads readiness under it before any Attempt.
 */
async function retainedReadiness(
	host: TickAdmissionHost,
	item: DispatchItem,
	previous: Receipt,
	reads: ReturnType<typeof pollWorkReads>,
): Promise<QueueReadiness> {
	const holds = host.missingSessionReads;
	const key = `${item.id}:${item.version}:${previous.session}`;
	const held = holds.get(key);
	if (held && Date.now() < held.until) {
		if (held.readiness) return held.readiness;
	} else {
		try {
			return await host.call<QueueReadiness>(
				["work", "readiness", item.id],
				previous.session,
				previous.executorKey,
			);
		} catch (error) {
			if (!isMissingAgentSession(error)) throw error;
			host.log(
				"retained-session-missing",
				item.id,
				`Session ${previous.session} is gone; its saved checkout is kept and a fresh session starts when the Work is ready`,
			);
		}
	}
	const now = Date.now();
	for (const [other, { until }] of holds) if (until <= now) holds.delete(other);
	const read: { until: number; readiness?: QueueReadiness } = {
		until: now + MISSING_SESSION_RECHECK_MS,
	};
	holds.set(key, read);
	read.readiness = await reads.readiness(item);
	return read.readiness;
}

export async function checkReceiptEligibility(
	host: TickAdmissionHost,
	item: DispatchItem,
	assigned: ReturnType<typeof assignedExecutor>,
	retained: Receipt[],
	reads: ReturnType<typeof pollWorkReads>,
	observeSkip: ObserveAdmissionSkip,
	deferItemRead: DeferAdmissionRead,
): Promise<{ previous: Receipt | undefined } | undefined> {
	let previous: Receipt | undefined;
	try {
		if (existsSync(host.path(item))) previous = readReceipt(host.path(item));
	} catch (error) {
		deferItemRead(item, "receipt-read-deferred", error);
		return;
	}
	const identityApproval =
		typeof assigned === "string" ? host.identityApproval(assigned) : undefined;
	if (identityApproval) {
		observeSkip(item, identityApproval);
		await host.failOver(
			item,
			new RunnerIdentityApprovalError(identityApproval),
		);
		return;
	}
	if (
		previous?.preparationFailure?.message.includes(BOOTSTRAP_AWAITING_APPROVAL)
	) {
		delete previous.preparationFailure;
		host.save(host.path(item), previous);
	}
	if (
		previous?.held &&
		previous.note ===
			"Two hard-tier Attempts failed. Split the remaining outcome into smaller Work Items before another Attempt."
	) {
		// This old local hold could include environment failures. The
		// server now decides from the classified Attempt history.
		delete previous.held;
		host.save(host.path(item), previous);
	}
	if (
		previous?.phase === "settled" &&
		(previous.outcome === "cancelled" || previous.outcome === "rejected") &&
		previous.admissionState === "admitted" &&
		!previous.held &&
		previous.pendingCommitProof === undefined &&
		!previous.pendingObservation &&
		!previous.completionPending &&
		!host.running.has(item.id) &&
		!host.maintenance.has(item.id) &&
		(!previous.pid || !alive(previous.pid)) &&
		Date.now() >= (previous.recheckAt ?? 0)
	) {
		// Older reconciliation parked retryable results as terminal receipts.
		// Canonical history must permit retry before releasing the receipt.
		const history = await host.proof
			.admissionHistory(item.id, undefined, undefined, reads.attempts)
			.catch((error) => {
				observeSkip(item, String(error));
				host.log("receipt-recovery-held", item.id, String(error));
			});
		if (!history) return;
		const attempt = history.data.find(
			(row) =>
				row.id === previous.attemptId &&
				row.externalSessionKey === previous.session &&
				row.metadata?.dispatchVersion === item.version,
		);
		if (
			attempt &&
			(attempt.outcome === "rejected" ||
				cancelledWithoutVerdict(attempt, previous))
		) {
			previous.phase = "deferred";
			host.save(host.path(item), previous);
			host.log("receipt-reconciled", item.id, attempt.id);
		}
	}
	// Readiness can release an admission pause, but cannot erase an
	// agent's saved wait, including after a dispatcher restart.
	if (
		previous?.phase === "deferred" &&
		(previous.sharedDeferral ||
			(previous.admissionRetryAt !== undefined &&
				((previous.notBeforeDeferred && isSharedDeferral(previous.note)) ||
					savedAdmissionReasons(previous.note).some(
						(reason) => isRecord(reason) && isSharedDeferral(reason.detail),
					)))) &&
		!(
			previous.laneResult?.outcome === "deferred" &&
			previous.laneResult.notBefore
		) &&
		!previous.held &&
		!previous.approvalWait &&
		!hasRetiredQuestion(previous)
	) {
		const key = `shared-deferral:${item.id}:${item.version}`;
		if (Date.now() < (host.recheckAfter.get(key) ?? 0)) {
			observeSkip(
				item,
				previous.note ?? "Deferred Work is not ready",
				previous.admissionRetryAt ?? previous.recheckAt,
			);
			return;
		}
		host.holdRecheck(key);
		const readiness = await retainedReadiness(
			host,
			item,
			previous,
			reads,
		).catch((error) =>
			deferItemRead(
				item,
				"retained-readiness-deferred",
				error,
				host.recheckAfter.get(key),
			),
		);
		if (!readiness) return;
		if (!readiness.ready) {
			host.admission.rememberAttemptLimit(item, readiness);
			observeSkip(
				item,
				readiness.reasons[0]?.detail ?? "Deferred Work is not ready",
				previous.admissionRetryAt ?? previous.recheckAt,
			);
			return;
		}
		previous.recheckAt = 0;
		delete previous.admissionRetryAt;
		delete previous.sharedDeferral;
		delete previous.notBeforeDeferred;
		host.save(host.path(item), previous);
	}
	const blocked = previous?.liveCheckouts?.find(
		(live) => Date.now() < (live.blocked?.retryAt ?? 0),
	)?.blocked;
	if (blocked) {
		host.events.admissionErrors.set(item.id, blocked.reason);
		observeSkip(item, blocked.reason, blocked.retryAt);
		return;
	}
	if (Date.now() < (previous?.admissionRetryAt ?? 0)) {
		if (previous?.note && !isNotBeforeDeferral(previous))
			host.events.admissionErrors.set(item.id, previous.note);
		observeSkip(
			item,
			previous?.note ?? "Admission retry is deferred",
			previous?.admissionRetryAt,
		);
		return;
	}
	if (Date.now() < (previous?.preparationFailure?.retryAt ?? 0)) {
		host.events.admissionErrors.set(
			item.id,
			previous!.preparationFailure!.message,
		);
		await host.failOver(item, new Error(previous!.preparationFailure!.message));
		observeSkip(
			item,
			previous?.note ?? "Preparation retry is deferred",
			previous?.preparationFailure?.retryAt,
		);
		return;
	}
	if (
		previous?.phase === "settling" &&
		!host.running.has(item.id) &&
		!host.maintenance.has(item.id) &&
		(!previous.pid || !alive(previous.pid)) &&
		Date.now() >= (previous.recheckAt ?? 0)
	) {
		// The retained-receipt sweep yields to every preparation, so a busy
		// lane never reaches it. Retry settlement before the skip check so
		// a terminal Attempt defers and this revision can be re-admitted.
		host.settlementChecked.add(host.path(item));
		await host.retrySettlement(previous);
		return;
	}
	if (
		previous?.phase === "settled" &&
		previous.outcome === "succeeded" &&
		previous.completionPending === undefined
	) {
		previous.completionPending = true;
		host.save(host.path(item), previous);
	}
	const previousProcessFinished =
		previous &&
		(hasSettledOutcome(previous) ||
			hasRetiredQuestion(previous) ||
			((previous.waitResponseId !== undefined ||
				previous.waitReleasedAt !== undefined) &&
				previous.outcome === "cancelled" &&
				previous.admissionState === "admitted"));
	if (previous?.phase === "deferred" && nativePreparationTimedOut(previous))
		previous.held = false;
	const decision = item.metadata?.decisionContinuation;
	if (
		previous?.approvalWait &&
		previous.phase === "deferred" &&
		previous.version === item.version
	) {
		const approved =
			isRecord(decision) &&
			decision.kind === "approval" &&
			decision.requestId === previous.approvalWait.id;
		if (!approved) {
			const key = `approval-wait:${item.id}:${item.version}`;
			if (
				Date.now() <
				Math.max(previous.recheckAt ?? 0, host.recheckAfter.get(key) ?? 0)
			)
				return;
			const readiness = await retainedReadiness(
				host,
				item,
				previous,
				reads,
			).catch((error) => {
				host.holdRecheck(key, Date.now() + 60_000);
				deferItemRead(
					item,
					"retained-readiness-deferred",
					error,
					host.recheckAfter.get(key),
				);
			});
			if (!readiness) return;
			if (!readiness.ready) {
				host.admission.rememberAttemptLimit(item, readiness);
				previous.recheckAt = Date.now() + 60_000;
				host.save(host.path(item), previous);
				return;
			}
		}
		previous.recheckAt = 0;
	}
	if (previous?.version === item.version && hasRetiredQuestion(previous)) {
		observeSkip(
			item,
			"Waiting for an answer to the run's question. This ended run cannot accept answer messages. An organization owner/admin or the item's tedi owner/steward must record the answer in the Work description with update_work_item. The revised task can start a fresh Attempt; a Work comment alone does not resume it.",
		);
		return;
	}
	if (
		previous?.phase === "deferred" &&
		previous.laneResult?.outcome === "deferred" &&
		!previous.held &&
		isRecord(decision) &&
		typeof decision.responseId === "string" &&
		UUID_RE.test(decision.responseId) &&
		decision.responseId !== previous.decisionResponseId
	) {
		previous.recheckAt = 0;
		host.save(host.path(item), previous);
	}

	if (
		previous?.phase === "deferred" &&
		previous.laneResult?.outcome === "deferred" &&
		!previous.laneResult.notBefore &&
		!previous.held &&
		!previous.approvalWait &&
		!hasRetiredQuestion(previous) &&
		Date.now() < (previous.recheckAt ?? 0)
	) {
		const key = `deferral:${item.id}:${item.version}`;
		if (Date.now() >= (host.recheckAfter.get(key) ?? 0)) {
			const readiness = await reads.readiness(item).catch((error) => {
				host.holdRecheck(key, previous.recheckAt);
				deferItemRead(
					item,
					"readiness-deferred",
					error,
					host.recheckAfter.get(key),
				);
			});
			if (!readiness) return;
			// Only canonical readiness can release a saved wait after a
			// dependency or approval change; a restart is not a change.
			if (
				readiness.ready &&
				readiness.gates?.some(
					(gate) => gate.gate === "not_before" && gate.evaluation === "passed",
				)
			) {
				previous.recheckAt = 0;
				host.save(host.path(item), previous);
			} else host.holdRecheck(key, previous.recheckAt);
		}
	}

	if (
		previous?.phase === "settled" &&
		previous.outcome === "failed" &&
		previous.pendingCommitProof === undefined &&
		!previous.pendingObservation
	) {
		previous.phase = "deferred";
	}
	if (
		host.running.has(item.id) ||
		host.awaitingCleanup.has(item.id) ||
		host.preparing.has(item.id)
	) {
		// A newer revision waits for this runner's in-flight preparation,
		// which re-reads the Work and stops before admission.
		const held = await host
			.heldRunState(
				item.id,
				retained
					.filter((row) => row.itemId === item.id && row.attemptId)
					.sort((a, b) => b.version - a.version)[0],
			)
			.catch((error) => ({
				released: false,
				state: `Attempt state unread: ${String(error).slice(0, 200)}`,
			}));
		const reason = held.released
			? "Its ended run was released; a fresh Attempt can start on the next pass"
			: "Already preparing or running here";
		observeSkip(item, reason);
		host.logSkipped(item, `${reason} (${held.state})`);
		return;
	}
	if (
		previous &&
		(previous.admissionState === "unknown" ||
			previous.held ||
			(previous.attemptId && previous.phase !== "deferred") ||
			!["deferred", "failed", "preparing"].includes(previous.phase) ||
			(previous.pid && alive(previous.pid) && !previousProcessFinished) ||
			Date.now() < (previous.recheckAt ?? 0))
	) {
		const reason =
			"This Work revision has a retained receipt or pending reconciliation";
		if (
			previous.admissionState === "not_sent" &&
			previous.note &&
			!isNotBeforeDeferral(previous)
		)
			host.events.admissionErrors.set(item.id, previous.note);
		observeSkip(
			item,
			`${reason}${previous.note ? `: ${previous.note}` : ""}`,
			previous.recheckAt && Date.now() < previous.recheckAt
				? previous.recheckAt
				: undefined,
		);
		host.logSkipped(
			item,
			`${reason}${previous.note ? `: ${previous.note}` : ""}`,
		);
		return;
	}
	return { previous };
}
