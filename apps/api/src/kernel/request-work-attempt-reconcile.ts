import { publicWorkText } from "@tedix/api-contract/utils/work-billing-notes";
import type { KernelRequestPolicy } from "@tedix/api-contract/schemas/kernel-request";
import { getKernelRequest } from "@tedix/db/queries/kernel-requests/requests";
import { transitionKernelRequest } from "@tedix/db/queries/kernel-requests/transitions";
import { listWorkItemAttempts } from "@tedix/db/queries/work-items/attempt-reads";
import { proposeWorkDeliveryRepair } from "@tedix/db/queries/work-items/delivery-repair";
import { getWorkItemById } from "@tedix/db/queries/work-items/work-item-reads";
import type { KernelRequestRow } from "@tedix/db/schema/kernel-requests";
import type { BaseContext } from "../rpc/orpc";
import {
	runKernelAcceptanceChecks,
	type KernelRequestEvent,
} from "./request-coordinator";
import { applyKernelRequestEvent, driveKernelRequest } from "./request-driver";
import {
	deliveryChecks,
	workCommitDeliveryReader,
} from "./request-work-attempt-commit-reader";
import {
	DeliveryVerificationFailed,
	recordVerifiedDelivery,
	StewardAuthorityPending,
} from "./request-work-attempt-completion";

async function stableUuid(key: string) {
	const bytes = new Uint8Array(
		await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key)),
	);
	bytes[6] = (bytes[6]! & 15) | 80;
	bytes[8] = (bytes[8]! & 63) | 128;
	const s = [...bytes.slice(0, 16)]
		.map((x) => x.toString(16).padStart(2, "0"))
		.join("");
	return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20)}`;
}

export async function reconcileWorkAttemptKernelRequest(
	context: BaseContext,
	initial: KernelRequestRow,
	policy: KernelRequestPolicy,
) {
	let row = initial;
	const delivery = policy.workAttemptDelivery;
	const workItemId = row.snapshot.workItemId;
	if (
		row.sourceKind !== "work_attempt" ||
		!delivery ||
		!workItemId ||
		(delivery.workItemIds && !delivery.workItemIds.includes(workItemId)) ||
		row.snapshot.state === "learned" ||
		row.snapshot.state === "cancelled"
	)
		return row;
	const db = context.db;
	const now = () => new Date().toISOString();
	const apply = async (event: KernelRequestEvent) =>
		(row = await applyKernelRequestEvent(db, row, event, policy, now()));
	const [work, history] = await Promise.all([
		getWorkItemById(db, workItemId, row.organizationId),
		listWorkItemAttempts(db, {
			orgId: row.organizationId,
			workItemId,
			limit: 20,
		}).then((page) => page.data),
	]);
	const attempt = history.find((a) => a.id === row.sourceId);
	if (!work || !attempt?.outcome) return row;
	if (row.snapshot.state === "received")
		await apply({ kind: "file", workItemId });
	if (row.snapshot.state === "filed") {
		const checks = deliveryChecks(attempt, work.workKind);
		// Non-code Work with no commit has nothing for this tracker to verify.
		if (!checks) return apply({ kind: "cancel", attemptId: null });
		await apply({ kind: "brief", revision: 1, checks });
	}
	if (row.snapshot.state === "briefed")
		await apply({ kind: "start", attemptId: attempt.id });
	const reader = workCommitDeliveryReader(
		context,
		row,
		attempt,
		delivery,
		policy,
	);
	const drive = async () => {
		try {
			row =
				(await driveKernelRequest(
					db,
					row,
					policy,
					{
						readExecution: async () => ({
							attemptId: attempt.id,
							outcome:
								attempt.outcome === "expired" || attempt.outcome === "rejected"
									? "failed"
									: attempt.outcome,
						}),
						deliverReport: (current) =>
							recordVerifiedDelivery(context, current, attempt.id, workItemId),
					},
					reader,
					now,
				)) ?? row;
			return true;
		} catch (error) {
			if (error instanceof DeliveryVerificationFailed) {
				row = (await getKernelRequest(db, row)) ?? row;
				if (row.version !== error.requestVersion) return true;
				await apply({
					kind: "rechecked",
					acceptanceKey: error.acceptanceKey,
					observations: error.observations,
				});
				return true;
			}
			if (!(error instanceof StewardAuthorityPending)) throw error;
			const current = (await getKernelRequest(db, row)) ?? row;
			const transitionAt = now();
			row =
				(await transitionKernelRequest(db, {
					...current,
					expectedVersion: current.version,
					eventId: `${current.id}:${current.version + 1}`,
					nextAction: "ready_to_complete",
					nextDueAt: new Date(
						Date.parse(transitionAt) + policy.retryMs,
					).toISOString(),
					now: transitionAt,
				})) ?? current;
			return false;
		}
	};
	if (!(await drive())) return row;
	const s = row.snapshot;
	if (s.state !== "verifying" || s.delivery || !s.acceptanceKey) return row;
	if (
		s.outcome === "unknown" &&
		(s.probeAttempts ?? 0) >= policy.maxProbeAttempts
	) {
		// The probe budget is shared with Home; the delivery window decides here.
		const windowClosed =
			Date.now() >
			Date.parse(attempt.finishedAt ?? attempt.heartbeatAt) +
				delivery.verifyWindowMs;
		if (!windowClosed) return row;
		const observations = await runKernelAcceptanceChecks(s.checks, reader, now);
		await apply({
			kind: "checked",
			acceptanceKey: s.acceptanceKey,
			observations: observations.map((o) =>
				o.status === "unknown"
					? {
							...o,
							status: "fail",
							limitations: `${o.limitations ?? "Unverified"}; verification window closed`,
						}
					: o,
			),
		});
		if (row.snapshot.outcome === "verified") {
			await apply({
				kind: "delivery_intent",
				intentId: `${s.acceptanceKey}:report`,
			});
			await drive();
			return row;
		}
	}
	if (row.snapshot.outcome !== "failed") return row;
	const superseded = history[0] && history[0].id !== attempt.id;
	let receiptRef: string;
	if (
		superseded ||
		work.disposition === "completed" ||
		work.disposition === "cancelled"
	)
		receiptRef = `no-repair:${superseded ? "superseded" : work.disposition}`;
	else {
		const reasons = row.snapshot.observations
			.filter((o) => o.status !== "pass")
			.map((o) => o.limitations ?? "unverified");
		const repair = await proposeWorkDeliveryRepair(db, {
			id: await stableUuid(
				`delivery-repair:${row.organizationId}:${workItemId}`,
			),
			workItem: work,
			failedAttemptId: attempt.id,
			reason:
				attempt.outcome === "succeeded"
					? `Settled succeeded but delivery not verified: ${reasons.join("; ")}`
					: `Attempt ${attempt.outcome}: ${publicWorkText(attempt.summary ?? "no summary")}`,
			now: now(),
		});
		if (!repair) return row;
		receiptRef = `work-repair:${repair.id}`;
	}
	const intentId = `${row.snapshot.acceptanceKey}:repair`;
	await apply({ kind: "delivery_intent", intentId });
	await apply({
		kind: "delivered",
		intentId,
		status: "acknowledged",
		receiptRef,
	});
	return apply({ kind: "learn", disposition: "no_new_lesson" });
}
