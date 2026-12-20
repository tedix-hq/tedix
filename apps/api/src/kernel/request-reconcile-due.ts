import { getKernelRequest } from "@tedix/db/queries/kernel-requests/requests";
import {
	listDueKernelRequestsWithHomeRuns,
	rearmKernelRequestTimers,
} from "@tedix/db/queries/kernel-requests/scheduling";
import type {
	RearmKernelRequestParams,
	TransitionKernelRequestParams,
} from "@tedix/db/queries/kernel-requests/transition-types";
import { transitionKernelRequests } from "@tedix/db/queries/kernel-requests/transitions";
import type { KernelRequestRow } from "@tedix/db/schema/kernel-requests";
import { withD1Ledger } from "@tedix/db/d1-ledger";
import { createLogger } from "@tedix/worker-kit/logger";
import type { BaseContext } from "../rpc/orpc";
import { reconcileHomeKernelRequest } from "./request-home-reconcile";
import { readKernelRequestPolicy } from "./request-policy";
import {
	KERNEL_RECONCILE_WORK_MS,
	KernelReconcileDeferred,
	limitKernelReconcileDeadline,
	withKernelReconcileBudget,
} from "./request-reconcile-budget";

const DEFAULT_MAX_READER_ATTEMPTS = 3;
const HOME_RECONCILE_CONCURRENCY = 2;

const kernelRequestLog = createLogger<{
	requestId: string;
	errorType: string;
	exhausted: boolean;
	nextDueAt: string | null;
}>({ component: "kernel.request" });

function rearmOf(
	row: KernelRequestRow,
	nextDueAt: string,
	now: string,
): RearmKernelRequestParams {
	return {
		organizationId: row.organizationId,
		ownerUserId: row.ownerUserId,
		id: row.id,
		expectedVersion: row.version,
		expectedNextDueAt: row.nextDueAt!,
		nextDueAt,
		now,
	};
}

async function measureReconcileStage<T>(
	stage: "policy" | "capture" | "due" | KernelRequestRow["sourceKind"],
	run: () => Promise<T>,
): Promise<T> {
	const startedAt = Date.now();
	let status = "failure";
	try {
		const result = await withD1Ledger(
			`kernel-request-reconcile.${stage}`,
			run,
			{
				alwaysLog: true,
			},
		);
		status = "success";
		return result;
	} finally {
		console.log({
			event: "kernel.request_reconcile.stage",
			stage,
			status,
			durationMs: Date.now() - startedAt,
		});
	}
}

export async function reconcileDueHomeKernelRequests(
	context: BaseContext,
	organizationId: string,
	deadline = Date.now() + KERNEL_RECONCILE_WORK_MS,
) {
	return withKernelReconcileBudget(deadline, () =>
		reconcileDueRequests(context, organizationId, deadline),
	);
}

async function reconcileDueRequests(
	context: BaseContext,
	organizationId: string,
	deadline: number,
) {
	const startedAt = Date.now();
	const policy = await measureReconcileStage("policy", () =>
		readKernelRequestPolicy(context, organizationId),
	);
	if (policy) deadline = Math.min(deadline, startedAt + policy.runBudgetMs);
	limitKernelReconcileDeadline(deadline);
	if (Date.now() >= deadline) return 0;
	if (policy?.workAttemptDelivery)
		await measureReconcileStage("capture", async () =>
			(
				await import("./request-work-attempt-capture")
			).captureDispatcherWorkAttempts(context, organizationId, policy),
		);
	const sources = await measureReconcileStage("due", () =>
		listDueKernelRequestsWithHomeRuns(context.db, {
			organizationId,
			now: new Date().toISOString(),
			limit: 20,
		}),
	);
	if (sources.length === 0) return 0;
	const rows = sources.map(({ request }) => request);
	const sourcesByRequest = new Map(
		sources.map((source) => [source.request.id, source]),
	);
	if (!policy) {
		// Preserve the configured interval already recorded on each request.
		// Paused tenants must yield the bounded cross-tenant recovery scan.
		// The first pause records the new next action; later pauses only move
		// the timer, which needs no new version or history event.
		const nextAction = "restore_request_coordinator_configuration";
		const transitions: TransitionKernelRequestParams[] = [];
		const rearms: RearmKernelRequestParams[] = [];
		for (const row of rows) {
			const retryMs = Math.max(
				1000,
				Date.parse(row.nextDueAt!) - Date.parse(row.updatedAt),
			);
			const nowMs = Date.now();
			const nextDueAt = new Date(nowMs + retryMs).toISOString();
			const now = new Date(nowMs).toISOString();
			if (row.nextAction === nextAction)
				rearms.push(rearmOf(row, nextDueAt, now));
			else
				transitions.push({
					...row,
					expectedVersion: row.version,
					eventId: `${row.id}:${row.version + 1}`,
					nextAction,
					nextDueAt,
					now,
				});
		}
		await transitionKernelRequests(context.db, transitions);
		await rearmKernelRequestTimers(context.db, rearms);
		return rows.length;
	}
	let recovered = 0;
	const transitions: TransitionKernelRequestParams[] = [];
	const rearms: RearmKernelRequestParams[] = [];
	const reconcile = async (row: KernelRequestRow) => {
		if (Date.now() >= deadline) return;
		const rowPolicy = {
			...policy,
			runBudgetMs: Math.max(1, deadline - Date.now()),
			probeTimeoutMs: Math.max(
				1,
				Math.min(policy.probeTimeoutMs, deadline - Date.now()),
			),
		};
		try {
			const updated = await measureReconcileStage(row.sourceKind, async () =>
				row.sourceKind === "home"
					? await reconcileHomeKernelRequest(
							context,
							row,
							rowPolicy,
							sourcesByRequest.get(row.id)?.homeRun,
							sourcesByRequest.get(row.id),
						)
					: row.sourceKind === "work_attempt"
						? await (
								await import("./request-work-attempt-reconcile")
							).reconcileWorkAttemptKernelRequest(context, row, rowPolicy)
						: await (
								await import("./request-local-source")
							).reconcileLocalKernelRequest(context, row, rowPolicy),
			);
			if (updated.version !== row.version) recovered++;
			if (
				updated.nextDueAt &&
				updated.nextAction === "restore_request_reader" &&
				updated.snapshot.state === "verifying" &&
				!updated.snapshot.delivery &&
				(updated.snapshot.probeAttempts ?? 0) >= policy.maxProbeAttempts
			) {
				// Exhausted probes return unchanged rather than throwing a reader
				// failure. Reconcile successors first, then stop their stale timers.
				transitions.push({
					...updated,
					expectedVersion: updated.version,
					eventId: `${updated.id}:${updated.version + 1}`,
					snapshot: { ...updated.snapshot, state: "cancelled" },
					nextAction: "reader_recovery_exhausted",
					nextDueAt: null,
					now: new Date().toISOString(),
				});
				return;
			}
			const nowMs = Date.now();
			const now = new Date(nowMs).toISOString();
			if (updated.nextDueAt && updated.nextDueAt <= now) {
				// Unchanged sources need less polling; transitions reset this interval.
				const previousRetryMs = Math.max(
					policy.retryMs,
					Date.parse(updated.nextDueAt) - Date.parse(updated.updatedAt),
				);
				const retryMs = Math.max(
					policy.retryMs,
					Math.min(15 * 60_000, 2 * previousRetryMs),
				);
				rearms.push(
					rearmOf(updated, new Date(nowMs + retryMs).toISOString(), now),
				);
			}
		} catch (error) {
			// A reader can fail after a durable transition. Fence the current row,
			// not the stale input, and never reopen a request closed meanwhile.
			const current = await getKernelRequest(context.db, row);
			const nowMs = Date.now();
			const now = new Date(nowMs).toISOString();
			let exhausted = false;
			let nextDueAt: string | null = current?.nextDueAt ?? null;
			if (current?.nextDueAt && current.nextDueAt <= now) {
				const deferred = error instanceof KernelReconcileDeferred;
				const readerRecoveryAttempts = deferred
					? current.snapshot.readerRecoveryAttempts
					: (current.snapshot.readerRecoveryAttempts ?? 0) + 1;
				exhausted =
					!deferred &&
					(readerRecoveryAttempts ?? 0) >=
						(rowPolicy.maxReaderAttempts ?? DEFAULT_MAX_READER_ATTEMPTS);
				nextDueAt = exhausted
					? null
					: new Date(nowMs + policy.retryMs).toISOString();
				transitions.push({
					...current,
					expectedVersion: current.version,
					eventId: `${current.id}:${current.version + 1}`,
					snapshot: {
						...current.snapshot,
						...(readerRecoveryAttempts === undefined
							? {}
							: { readerRecoveryAttempts }),
						...(exhausted ? { state: "cancelled" as const } : {}),
					},
					nextAction: deferred
						? current.nextAction
						: exhausted
							? "reader_recovery_exhausted"
							: "restore_request_reader",
					nextDueAt,
					now,
				});
			}
			kernelRequestLog.warn("Kernel request recovery deferred", {
				event: "kernel.request.recovery_deferred",
				requestId: row.id,
				errorType: error instanceof Error ? error.name : "unknown",
				exhausted,
				nextDueAt,
			});
		}
	};
	// Only database-backed Home checks overlap. Repository probes and other
	// source adapters retain serial admission within the existing run budget.
	const databaseOnly = (row: KernelRequestRow) =>
		row.sourceKind === "home" &&
		row.snapshot.checks.every(
			(check) =>
				check.kind === "home_response" || check.kind === "os_output_revision",
		);
	const failures: unknown[] = [];
	const homeRows = rows.filter(databaseOnly).values();
	const results = await Promise.allSettled([
		...Array.from({ length: HOME_RECONCILE_CONCURRENCY }, async () => {
			// Each Home reply can touch several log databases. Wait for a slot
			// before starting another row, leaving unstarted timers due.
			for (const row of homeRows) {
				if (Date.now() >= deadline) break;
				try {
					await reconcile(row);
				} catch (error) {
					failures.push(error);
				}
			}
		}),
		(async () => {
			let repositoryRows = 0;
			for (const row of rows.filter((row) => !databaseOnly(row))) {
				const repository =
					row.sourceKind === "work_attempt" ||
					row.snapshot.checks.some(
						(check) => check.kind === "repository_delivery",
					);
				// One repository source can require many sequential Ship and log reads.
				if (repository && repositoryRows++ >= 1) continue;
				await reconcile(row);
			}
		})(),
	]);
	await transitionKernelRequests(context.db, transitions);
	await rearmKernelRequestTimers(context.db, rearms);
	for (const result of results)
		if (result.status === "rejected") failures.push(result.reason);
	if (failures.length)
		throw new AggregateError(failures, "Kernel request recovery failed");
	return recovered;
}
