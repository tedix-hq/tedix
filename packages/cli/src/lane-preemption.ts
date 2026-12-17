import { readFileSync } from "node:fs";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { WorkAttempt } from "./lane-receipts";
import { inspectLanePush } from "./lane-landing";
import { alive } from "./lane-processes";
import type { Receipt } from "./lane-receipts";
import { isAttemptRefusal } from "./lease-renewer";
import type { WorkRunner } from "./work-runner";

const STOP_WAIT_MS = 10_000;
const RUN_END_WAIT_MS = 60_000;

function readRow(path: string): Receipt | undefined {
	try {
		return JSON.parse(readFileSync(path, "utf8")) as Receipt;
	} catch {
		return undefined;
	}
}

async function comment(runner: WorkRunner, itemId: string, body: string) {
	await runner
		.call(["work", "comment", itemId, "--body", body])
		.catch((error: unknown) =>
			runner.log("preemption-note-failed", itemId, String(error)),
		);
}

async function stopProcess(pid: number) {
	try {
		process.kill(-pid, "SIGTERM");
	} catch {}
	for (let waited = 0; waited < STOP_WAIT_MS && alive(pid); waited += 250)
		await new Promise((done) => setTimeout(done, 250));
	if (alive(pid))
		try {
			process.kill(-pid, "SIGKILL");
		} catch {}
}

/**
 * Answers a pause request urgent Work left for one of this runner's runs:
 * pauses its Attempt under the run's own identity, stops the agent and keeps
 * the checkout and session for the resume. A run that cannot pause now
 * declines, and the urgent Work asks another run on its next pass.
 */
async function pauseForUrgentWork(runner: WorkRunner, live: Receipt) {
	const admission = runner.deps.machineAdmission;
	const itemId = live.itemId;
	const path = runner.path({ id: itemId, version: live.version });
	const request = admission.preemptionFor(path);
	if (!request) return;
	const row = readRow(path);
	const decline = (why: string) => {
		admission.answerPreemption(path, false);
		runner.log("preemption-declined", itemId, why);
	};
	if (
		!row ||
		row.phase !== "running" ||
		!row.pausable ||
		!row.attemptId ||
		!row.pid ||
		!alive(row.pid) ||
		row.pendingCommitProof !== undefined ||
		row.approvalWait ||
		row.leaseRejected ||
		row.interrupted
	)
		return decline("The run is not between pausable steps");
	if (row.repo && row.session) {
		const push = await inspectLanePush(row.repo, row.itemId, row.session).catch(
			() => undefined,
		);
		if (push?.state === "pending")
			return decline("The run is waiting for its push to land");
	}
	const urgent = request.urgentTitle
		? `${request.urgentItemId} (${request.urgentTitle})`
		: request.urgentItemId;
	const reason = `Paused so urgent Work ${urgent} can use this Mac's run slot; ${row.priority ?? "lower"}-priority Work resumes when a slot frees.`;
	const control = runner.deps.createAttemptControl(runner.options.scope);
	try {
		await control.pause(row, reason, row.version);
	} catch (error) {
		return decline(`The pause was refused: ${String(error).slice(0, 300)}`);
	}
	admission.answerPreemption(path, true);
	const attemptId = row.attemptId;
	// The run's own turn loop and cleanup stop here without settling; only
	// this paused receipt is saved for the Attempt from now on.
	runner.releasedAttempts.set(attemptId, row);
	await stopProcess(row.pid);
	const task = runner.running.get(itemId);
	if (task)
		await Promise.race([
			task.catch(() => undefined),
			new Promise((done) => setTimeout(done, RUN_END_WAIT_MS)),
		]);
	row.phase = "paused";
	row.paused = { at: Date.now(), reason, urgentItemId: request.urgentItemId };
	delete row.pid;
	delete row.processIdentity;
	runner.save(path, row);
	runner.releasedAttempts.delete(attemptId);
	runner.log(
		"preempted",
		itemId,
		`Attempt ${attemptId} paused for urgent Work ${request.urgentItemId}; checkout ${row.repo} and session ${row.session} are kept`,
	);
	await comment(
		runner,
		itemId,
		`${reason} Attempt ${attemptId} keeps its checkout and agent session and continues where it stopped.`,
	);
	await comment(
		runner,
		request.urgentItemId,
		`Every run slot on this Mac was busy, so ${row.priority ?? "lower"}-priority Work ${row.itemId}${row.title ? ` (${row.title})` : ""} was paused (Attempt ${attemptId}) to start this urgent Work. The paused run resumes when a slot frees.`,
	);
}

/** Continues a paused run once a slot is free and no urgent Work is waiting for it. */
async function resumePaused(runner: WorkRunner, row: Receipt) {
	const path = runner.path({ id: row.itemId, version: row.version });
	if (runner.running.has(row.itemId) || runner.preparing.has(row.itemId))
		return;
	if (!runner.deps.machineAdmission.canResume(path)) return;
	const control = runner.deps.createAttemptControl(runner.options.scope);
	let attempt: WorkAttempt | undefined;
	try {
		const result = await control.resume(row);
		if (isRecord(result) && isRecord(result.attempt))
			attempt = result.attempt as unknown as WorkAttempt;
	} catch (error) {
		runner.log("preemption-resume-failed", row.itemId, String(error));
		// An Attempt that ended, or whose Work changed while it was paused,
		// cannot continue. Release it like any expired run; its checkout is
		// kept for the next Attempt.
		if (!isAttemptRefusal(error, "heartbeat")) return;
		row.phase = "admitted";
		delete row.paused;
		runner.deps.machineAdmission.answerPreemption(path, false);
		await runner.leases.releaseExpired(row);
		return;
	}
	if (!attempt) return;
	const pausedFor = row.paused?.urgentItemId;
	row.phase = "admitted";
	delete row.paused;
	runner.save(path, row);
	runner.deps.machineAdmission.answerPreemption(path, false);
	runner.log(
		"preemption-resumed",
		row.itemId,
		`Attempt ${attempt.id} resumed after urgent Work ${pausedFor ?? "unknown"} took its slot`,
	);
	await comment(
		runner,
		row.itemId,
		`Resumed Attempt ${attempt.id}: a run slot on this Mac is free again. The run continues in the same checkout and agent session.`,
	);
	runner.recovery.resumeAfterRestart(row, attempt);
}

/** One pass: answer pause requests for this runner's runs, then resume paused ones. */
export async function servePreemption(runner: WorkRunner) {
	if (runner.stopping) return;
	const { receipts } = runner.scanReceipts();
	for (const row of receipts) {
		try {
			if (row.phase === "running" && runner.running.has(row.itemId))
				await pauseForUrgentWork(runner, row);
		} catch (error) {
			runner.log("preemption-failed", row.itemId, String(error));
		}
	}
	for (const row of receipts) {
		if (row.phase !== "paused") continue;
		try {
			await resumePaused(runner, row);
		} catch (error) {
			runner.log("preemption-resume-failed", row.itemId, String(error));
		}
	}
}
