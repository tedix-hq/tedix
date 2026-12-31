import { agentDirectory } from "./agent-traits";
import type { DispatchItem } from "./lane-dispatch-projection";
import { requestedRun } from "./lane-dispatch-calls";
import { reapLaneProcess } from "./lane-process-recovery";
import { alive } from "./lane-processes";
import {
	MAX_CONNECTION_WAITS,
	MAX_TURN_END_READ_RETRIES,
} from "./lane-receipt-schema";
import type { Receipt, WorkAttempt } from "./lane-receipts";
import type { LaneRecoveryHost } from "./lane-recovery-host";
import { receiptSessionExecutor } from "./lane-retry-state";
import type { LocalExecutor } from "./lane-routing";
import { startOwnRun } from "./own-runs";
import { collectsPendingTurn } from "./runner-live-checkouts";

/**
 * True once the process recorded for a run left by a stopped runner is gone.
 * A process still running is stopped only when its launch identity matches:
 * its output has no reader, and the resumed session continues its work.
 */
export async function stopForResume(
	host: LaneRecoveryHost,
	row: Receipt,
): Promise<boolean> {
	if (!row.pid || !alive(row.pid)) return true;
	if (
		!row.processIdentity ||
		!(await reapLaneProcess(
			row.pid,
			row.session!,
			row.processIdentity,
			row.repo &&
				agentDirectory(receiptSessionExecutor(row.session)!, row.repo),
		))
	)
		return false;
	const pid = row.pid;
	for (let waited = 0; waited < 10_000 && alive(pid); waited += 250)
		await new Promise((done) => setTimeout(done, 250));
	if (alive(pid))
		try {
			process.kill(-pid, "SIGKILL");
		} catch {}
	if (alive(pid)) {
		host.log(
			"restart-resume-stop-failed",
			row.itemId,
			`Process ${pid} left by the previous runner is still alive after the SIGKILL attempt`,
		);
		return false;
	}
	host.log(
		"restart-resume-stopped",
		row.itemId,
		`Stopped process ${pid} left by the previous runner; its session ${row.session} continues under Attempt ${row.attemptId}`,
	);
	return true;
}

export function resumeAfterRestart(
	host: LaneRecoveryHost,
	row: Receipt,
	attempt: WorkAttempt,
) {
	// An executor still in backoff — for example after a provider sign-in
	// rejection — is not resumed yet; the receipt stays admitted and a
	// later pass tries again.
	const resumeExecutor = receiptSessionExecutor(row.session) as
		| LocalExecutor
		| undefined;
	const backoffUntil = resumeExecutor
		? (host.budgets[resumeExecutor]?.backoffUntil ?? 0)
		: 0;
	if (backoffUntil > Date.now()) {
		host.log(
			"restart-resume-paused",
			row.itemId,
			`${resumeExecutor} is in backoff until ${new Date(backoffUntil).toISOString()}`,
		);
		return;
	}
	const model =
		typeof row.routing?.configuredModel === "string"
			? row.routing.configuredModel
			: row.model;
	const routePaused = () => {
		const reason =
			resumeExecutor &&
			!collectsPendingTurn(row) &&
			host.offers.routeBackoff({ id: row.itemId }, resumeExecutor, model);
		if (!reason) return false;
		host.log("restart-resume-paused", row.itemId, reason);
		return true;
	};
	if (routePaused() || Date.now() < (row.resumeFault?.retryAt ?? 0)) return;
	if (host.running.has(row.itemId)) return;
	const wait = host.deps.machineAdmission.resumeStep(
		host.path({ id: row.itemId, version: row.version }),
		row.priority === "urgent",
	);
	if (wait) {
		host.log(
			"restart-resume-waiting",
			row.itemId,
			host.deps.machineAdmission.resumeProgress()?.summary ?? wait,
		);
		return;
	}
	startOwnRun(host.running, row.itemId, () =>
		host
			.call<{ workItem?: DispatchItem }>([
				"work",
				"get",
				row.itemId,
				"--input",
				'{"detail":"full"}',
			])
			.then(({ workItem }) => {
				if (!workItem) throw new Error("Work read returned no item");
				if (workItem.version !== row.version) {
					host.log(
						"restart-resume-fallback",
						row.itemId,
						`The Work changed to revision ${workItem.version} while revision ${row.version} ran; Attempt ${row.attemptId} is not continued and the new revision starts again`,
					);
					return;
				}
				if (routePaused()) return;
				host.log(
					"restart-resume",
					row.itemId,
					`Continuing ${row.session}${model ? ` on ${model}` : ""} under Attempt ${row.attemptId} in ${row.repo} after the runner restarted`,
				);
				// Resumes skip the start queue: they are work in progress, not new Work.
				return requestedRun.run({ direct: true }, () =>
					host.admission.execute(workItem, row, attempt),
				);
			})
			.catch((error) =>
				host.log("restart-resume-failed", row.itemId, String(error)),
			),
	);
}

export function turnEndRetryDelayMs(
	host: LaneRecoveryHost,
	retry: number,
): number {
	return host.deps.turnEndRetryMs
		? host.deps.turnEndRetryMs(retry)
		: Math.min(5 * 60_000, 15_000 * 2 ** Math.min(retry - 1, 5));
}

export function recoverPendingTurnEnd(
	host: LaneRecoveryHost,
	row: Receipt,
	attempt: WorkAttempt,
) {
	if (Date.now() < (row.resumeFault?.retryAt ?? 0)) return;
	host.log(
		"turn-end-read-recovery",
		row.itemId,
		row.pendingTurnEnd?.connectionWaits && !row.pendingTurnEnd.retries
			? `Trying the next turn of ${row.session} again under Attempt ${row.attemptId} (wait ${row.pendingTurnEnd.connectionWaits}/${MAX_CONNECTION_WAITS})`
			: `Retrying turn-end follow-up read for ${row.session} under Attempt ${row.attemptId} (retry ${row.pendingTurnEnd?.retries ?? 1}/${MAX_TURN_END_READ_RETRIES})`,
	);
	startOwnRun(host.running, row.itemId, () =>
		host
			.call<{ workItem?: DispatchItem }>([
				"work",
				"get",
				row.itemId,
				"--input",
				'{"detail":"full"}',
			])
			.then(({ workItem }) => {
				if (!workItem) throw new Error("Work read returned no item");
				if (workItem.version !== row.version) {
					host.log(
						"turn-end-read-recovery-aborted",
						row.itemId,
						`The Work changed to revision ${workItem.version} while revision ${row.version} ran; Attempt ${row.attemptId} is not continued`,
					);
					return;
				}
				return requestedRun.run({ direct: true }, () =>
					host.admission.execute(workItem, row, attempt),
				);
			})
			.catch((error) =>
				host.log("turn-end-read-recovery-failed", row.itemId, String(error)),
			),
	);
}
