import { sharedRunnerProblem } from "@tedix/api-contract/utils/runner-problem";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { appendFileSync, readFileSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";
import { RunnerThroughput, startRunnerThroughput } from "./runner-throughput";
import { recordDispatcherAdmissionPass } from "./dispatcher-health-record";
import { loggedAdmissionReference } from "./dispatcher-health-receipts";
import { readSource, updateSource } from "./dispatcher-health-source";
import { idleReason } from "./lane-idle";
import { type RunnerDeps } from "./runner-deps";

/**
 * `dispatcher.log` rotates to `dispatcher.log.1` past this size. The runner's
 * stderr log is capped in place by the supervisor (supervise-runners), which
 * owns the file it redirects into.
 */
const DISPATCHER_LOG_CAP_BYTES = 4 * 1024 * 1024;
/**
 * A per-item state log repeats at most this often while its reason stays the
 * same; logging every pass grew a busy lane's log to gigabytes in a day.
 */
const STATE_LOG_REPEAT_MS = 60 * 60_000;
/** The per-pass events the repeat limit applies to. */
const STATE_LOG_EVENTS = new Set([
	"restart-resume-waiting",
	"skipped",
	"route-backoff",
	"waiting-on-user",
	"admission-rechecked",
	"scheduler-admission-held",
]);
/**
 * Skips of a Work revision are logged once per reason: the Work must change
 * before the runner's answer can. Repeating them hourly put several hundred
 * skips an hour into the logs of a board with a few hundred items.
 */
const LOGGED_SKIPS_CAP = 8192;

export class RunnerLog {
	constructor(
		private readonly directory: string,
		private readonly scope: string[],
	) {
		this.restoreLogHistory();
	}
	private passAdmissions = 0;
	readonly admissionErrors = new Map<string, string>();
	readonly idleItems = new Map<string, ReturnType<typeof idleReason>>();
	/** The reason and time of each item's last written state log. */
	private loggedStates = new Map<string, { reason: string; at: number }>();
	/** Item, Work revision and reason of each skip already in the log. */
	private loggedSkips = new Set<string>();
	/** Last Attempt logged as admitted per item, so a re-poll logs it once. */
	private admittedAttempts = new Map<string, string>();
	private throughput?: RunnerThroughput;

	reportThroughput(
		signal: AbortSignal,
		machineName: string,
		darkWake: RunnerDeps["darkWake"],
	) {
		this.throughput = new RunnerThroughput();
		startRunnerThroughput(
			this.throughput,
			machineName,
			this.scope,
			darkWake,
			signal,
			(reason) =>
				this.log(
					"throughput-report-failed",
					undefined,
					`Runner throughput reporting unavailable: ${reason}`,
				),
		);
	}

	private rememberSkip(key: string) {
		this.loggedSkips.delete(key);
		this.loggedSkips.add(key);
		if (this.loggedSkips.size > LOGGED_SKIPS_CAP)
			this.loggedSkips.delete(this.loggedSkips.values().next().value!);
	}

	private restoreLogHistory() {
		const source = readSource(this.directory);
		const legacyAdmissionAt = source?.latestAdmission
			? undefined
			: source?.lastAdmissionAt;
		let latestAdmission: ReturnType<typeof loggedAdmissionReference>;
		for (const file of ["dispatcher.log.1", "dispatcher.log"]) {
			let contents: string;
			try {
				contents = readFileSync(join(this.directory, file), "utf8");
			} catch {
				continue;
			}
			for (const line of contents.split("\n")) {
				const mayMatchAdmission =
					legacyAdmissionAt &&
					line.includes(legacyAdmissionAt) &&
					line.includes('"event":"admitted"');
				if (!mayMatchAdmission && !line.includes('"event":"skipped"')) continue;
				try {
					const row: unknown = JSON.parse(line);
					if (!isRecord(row)) continue;
					if (
						mayMatchAdmission &&
						row.event === "admitted" &&
						row.at === legacyAdmissionAt &&
						row.organization === source?.organization
					) {
						latestAdmission = loggedAdmissionReference(row) ?? latestAdmission;
					}
					if (
						row.event !== "skipped" ||
						typeof row.itemId !== "string" ||
						typeof row.workVersion !== "number" ||
						typeof row.reason !== "string"
					)
						continue;
					this.rememberSkip(skipKey(row.itemId, row.workVersion, row.reason));
				} catch {
					// A partial line must not prevent the dispatcher from starting.
				}
			}
		}
		// Save the exact legacy match before it rotates out of the logs.
		if (latestAdmission) {
			updateSource(this.directory, { latestAdmission }, process.pid);
		}
	}

	log(
		event: string,
		itemId?: string,
		reason?: string,
		admission?: Parameters<RunnerThroughput["record"]>[3],
		workVersion?: number,
	) {
		const now = Date.now();
		const at = new Date(now).toISOString();
		if (
			itemId &&
			reason &&
			["skipped", "waiting-on-user", "execution-held"].includes(event)
		) {
			this.idleItems.set(
				itemId,
				event === "execution-held" ? "held" : idleReason(reason),
			);
		}
		if (event === "admitted" && itemId) {
			const attempt = /^Attempt (\S+?),/.exec(reason ?? "")?.[1];
			if (attempt && this.admittedAttempts.get(itemId) === attempt) {
				event = "admission-rechecked";
				reason = `Attempt ${attempt}`;
				admission = undefined;
			} else if (attempt) {
				if (this.admittedAttempts.size > 2048) this.admittedAttempts.clear();
				this.admittedAttempts.set(itemId, attempt);
			}
		}
		if (event === "admitted") {
			this.passAdmissions++;
			if (itemId) this.admissionErrors.delete(itemId);
		}
		if (event === "skipped-or-failed" && !itemId && reason)
			this.admissionErrors.set("runner", reason);
		// Idle reporting still sees every skip.
		if (event === "skipped" && itemId && reason && workVersion !== undefined) {
			const key = skipKey(itemId, workVersion, reason);
			if (this.loggedSkips.has(key)) return;
			this.rememberSkip(key);
		} else if (reason && STATE_LOG_EVENTS.has(event)) {
			const key = [event, itemId, workVersion]
				.filter((part) => part !== undefined)
				.join(":");
			const prior = this.loggedStates.get(key);
			if (
				prior &&
				(workVersion !== undefined || prior.reason === reason) &&
				now - prior.at < STATE_LOG_REPEAT_MS
			)
				return;
			if (this.loggedStates.size > 2048)
				for (const [state, last] of this.loggedStates)
					if (now - last.at >= STATE_LOG_REPEAT_MS)
						this.loggedStates.delete(state);
			this.loggedStates.set(key, { reason, at: now });
		}
		if (event !== "admitted" || admission)
			this.throughput?.record(now, event, reason, admission);
		const line = JSON.stringify({
			at,
			event,
			organization: this.scope[this.scope.indexOf("--organization") + 1],
			itemId,
			workVersion,
			reason,
		});
		const path = join(this.directory, "dispatcher.log");
		try {
			if (statSync(path).size > DISPATCHER_LOG_CAP_BYTES)
				renameSync(path, `${path}.1`);
		} catch {}
		try {
			appendFileSync(path, `${line}\n`, {
				mode: 0o600,
			});
		} catch (error) {
			// A delayed timer can finish after a stopped dispatcher's directory is
			// removed. Logging must not turn that completed cleanup into a crash.
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		process.stderr.write(`${line}\n`);
	}
	finishPass(complete: boolean) {
		recordDispatcherAdmissionPass(this.directory, {
			admitted: this.passAdmissions,
			errors: [...this.admissionErrors]
				.filter(
					([key, reason]) => key === "runner" || sharedRunnerProblem(reason),
				)
				.map(([, reason]) => reason),
			complete,
		});
		this.passAdmissions = 0;
		this.admissionErrors.clear();
	}
}

function skipKey(itemId: string, workVersion: number, reason: string) {
	return JSON.stringify([itemId, workVersion, reason]);
}
