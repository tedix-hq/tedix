import { sharedRunnerProblem } from "@tedix/api-contract/utils/runner-problem";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { appendFileSync, readFileSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";
import { RunnerThroughput, startRunnerThroughput } from "./runner-throughput";
import {
	recordDispatcherAdmission,
	recordDispatcherAdmissionPass,
} from "./dispatcher-health";
import { idleReason } from "./lane-idle";
import { type DispatcherDeps } from "./lane-dispatcher-deps";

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
/** The per-pass per-item events the repeat limit applies to. */
const STATE_LOG_EVENTS = new Set([
	"skipped",
	"waiting-on-user",
	"admission-rechecked",
]);

// Local diagnostics only. The watchdog, throughput and restart recovery use
// the original lifecycle events. Emit one row even when both names are known.
const diagnosticNames = new Map<
	string,
	{ event: string; legacyEvent: string }
>();
for (const [legacyEvent, event] of Object.entries({
	"machine-admission-held": "scheduler-admission-held",
	"routing-cache-loaded": "placement-cache-loaded",
	"routing-config-invalid": "placement-config-invalid",
	"routing-config-override": "placement-config-override",
	"routing-config-reloaded": "placement-config-reloaded",
	"routing-hold-note-failed": "placement-hold-note-failed",
	"routing-hold-save-failed": "placement-hold-save-failed",
	"routing-escalated": "placement-escalated",
	"routing-failover": "placement-failover",
	"lane-result-warning": "session-result-warning",
	"lane-moved": "runner-directory-moved",
})) {
	const names = { event, legacyEvent };
	diagnosticNames.set(event, names);
	diagnosticNames.set(legacyEvent, names);
}

export function runnerLogFields(event: string) {
	return diagnosticNames.get(event) ?? { event };
}

export class DispatcherLog {
	constructor(
		private readonly directory: string,
		private readonly scope: string[],
	) {
		this.restoreRecentSkipLogs();
	}
	private passAdmissions = 0;
	readonly admissionErrors = new Map<string, string>();
	readonly idleItems = new Map<string, ReturnType<typeof idleReason>>();
	/** The reason and time of each item's last written state log. */
	private loggedStates = new Map<string, { reason: string; at: number }>();
	/** Last Attempt logged as admitted per item, so a re-poll logs it once. */
	private admittedAttempts = new Map<string, string>();
	private throughput?: RunnerThroughput;

	reportThroughput(
		signal: AbortSignal,
		machineName: string,
		darkWake: DispatcherDeps["darkWake"],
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

	/** Carry the one-hour log limit through a dispatcher restart. */
	private restoreRecentSkipLogs() {
		const cutoff = Date.now() - STATE_LOG_REPEAT_MS;
		for (const file of ["dispatcher.log.1", "dispatcher.log"]) {
			let contents: string;
			try {
				contents = readFileSync(join(this.directory, file), "utf8");
			} catch {
				continue;
			}
			for (const line of contents.split("\n")) {
				if (!line.includes('"event":"skipped"')) continue;
				try {
					const row: unknown = JSON.parse(line);
					if (
						!isRecord(row) ||
						row.event !== "skipped" ||
						typeof row.itemId !== "string" ||
						typeof row.workVersion !== "number" ||
						typeof row.reason !== "string" ||
						typeof row.at !== "string"
					)
						continue;
					const at = Date.parse(row.at);
					if (at > cutoff)
						this.loggedStates.set(`skipped:${row.itemId}:${row.workVersion}`, {
							reason: row.reason,
							at,
						});
				} catch {
					// A partial line must not prevent the dispatcher from starting.
				}
			}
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
			recordDispatcherAdmission(this.directory, at);
		}
		if (event === "skipped-or-failed" && !itemId && reason)
			this.admissionErrors.set("runner", reason);
		// Idle reporting still sees every skip. A reason change is only
		// a new log event for states that are not tied to a Work revision.
		if (itemId && reason && STATE_LOG_EVENTS.has(event)) {
			const key =
				workVersion === undefined
					? `${event}:${itemId}`
					: `${event}:${itemId}:${workVersion}`;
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
			...runnerLogFields(event),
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
