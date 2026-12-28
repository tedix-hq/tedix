import { join } from "node:path";
import { DISPATCHER_HEALTH_REPORT_INTERVAL_MS } from "@tedix/api-contract/schemas/dispatcher-health";
import {
	collectDispatcherHealth,
	collectSupervisorBeats,
	type LocalDispatcherHealth,
} from "./dispatcher-health";
import { warmReceiptRecords } from "./receipt-records";
import { machineAdmission } from "./scheduler-admission";
import { reportedMachineToolsIdentity } from "./machine-tools-identity";
import { retryRead } from "./read-retry";
import type { HostAgentDeps } from "./host-agent";
import { configDir } from "./supervise-runtime";
import { supervisorMachineEvents } from "./supervisor-machine-events";

export const LIVE_HEALTH_INTERVAL_MS = 4_000;
const LIVE_ADMISSION_INTERVAL_MS = 20_000;
/** The supervisor's own beat; Tedix OS shows it down after 45 s of silence. */
export const SUPERVISOR_BEAT_INTERVAL_MS = 20_000;
/** Each report's retries share this; the first attempt gets DETAIL_TIMEOUT_MS. */
const HEALTH_REPORT_BUDGET_MS = 45_000;
const DETAIL_TIMEOUT_MS = 15_000;

export interface SupervisorHealthState {
	deps: Pick<HostAgentDeps, "env" | "read" | "now" | "sleep">;
	now: () => number;
	log: (line: string) => void;
	healthReportedAt: number;
	healthPass: Promise<void> | undefined;
	fullHealth: Map<string, LocalDispatcherHealth>;
	reportedHealth: Map<
		string,
		{ fingerprint: string; at: number; sample?: string }
	>;
	beating: boolean;
}

export function refreshHealth(
	state: SupervisorHealthState,
	live = false,
): void {
	const now = state.now();
	const full =
		now - state.healthReportedAt >= DISPATCHER_HEALTH_REPORT_INTERVAL_MS;
	if (state.healthPass || (!full && !live)) return;
	if (full) state.healthReportedAt = now;
	state.healthPass = (async () => {
		// A full report sums up every receipt; read the changed ones in the
		// background, so the supervisor's other timers keep running.
		if (full)
			await warmReceiptRecords(
				join(configDir(state.deps.env), "dispatchers"),
			).catch(() => {});
		await reportHealth(state, changedHealth(state, state.now(), full, live));
	})()
		.catch((error) =>
			state.log(`health report failed: ${String(error).slice(0, 200)}`),
		)
		.finally(() => {
			state.healthPass = undefined;
		});
}

/** The reports that differ from what Tedix last received, or all when `full`. */
function changedHealth(
	state: SupervisorHealthState,
	now: number,
	full: boolean,
	live: boolean,
) {
	const reports = collectDispatcherHealth(
		state.deps.env,
		now,
		reportedMachineToolsIdentity(state.deps.env, now),
		full ? undefined : state.fullHealth,
	);
	if (full)
		state.fullHealth = new Map(reports.map((report) => [report.lane, report]));
	// Sample the same machine-wide gate as admission. Send one copy per organization.
	const machines = new Set<string>();
	let admission: NonNullable<LocalDispatcherHealth["duty"]>["admission"];
	if (
		live &&
		reports.some((report) => report.running && report.duty?.kind === "service")
	) {
		try {
			const machine = machineAdmission({
				configRoot: configDir(state.deps.env),
				background: true,
			});
			const status = machine.status();
			admission = {
				availableMemoryBytes: status.availableMemoryBytes,
				minAvailableMemoryBytes: status.minAvailableMemoryBytes,
				availableDiskBytes: status.availableDiskBytes,
				minAvailableDiskBytes: status.minAvailableDiskBytes,
				holdReason:
					status.availableMemoryBytes === undefined
						? "Machine admission could not read its state"
						: (machine.resumeProgress()?.summary ?? status.holdReason),
			};
		} catch {
			admission = {
				holdReason: "Machine admission could not read its state",
			};
		}
	}
	return reports.flatMap((report) => {
		const key = `${report.organization}\0${report.workspace}\0${report.lane}`;
		const scope = `${report.organization}\0${report.workspace}`;
		const duty = report.duty;
		if (
			admission &&
			report.running &&
			duty?.kind === "service" &&
			!machines.has(scope)
		) {
			machines.add(scope);
			duty.admission = admission;
		}
		const fingerprint = JSON.stringify([
			report.running,
			duty?.state,
			duty?.appliedRoutingRevision,
			duty?.lastProblem,
			duty?.latestAdmission?.attemptId,
			duty?.recentRestarts,
			duty?.dispatcherHoldReason?.replace(/\d+(?:\.\d+)?/g, "#"),
			duty?.admission?.holdReason?.replace(/\d+(?:\.\d+)?/g, "#"),
			duty?.admission?.minAvailableMemoryBytes,
			duty?.admission?.minAvailableDiskBytes,
			duty?.providerPauses,
			duty?.providers?.map((row) => [
				row.id,
				row.connected,
				row.allowanceLeftPercent,
				row.resetsAt,
				row.backoffUntil,
				row.backoffKind,
				row.recentFailures,
			]),
		]);
		const previous = state.reportedHealth.get(key);
		// Only the collection time may differ. Preserve the duty's own observation
		// and changes outside the fast fingerprint, such as a new top reason.
		const sample = duty?.admission
			? JSON.stringify({ ...report, observedAt: undefined })
			: undefined;
		if (
			!full &&
			previous?.fingerprint === fingerprint &&
			(!duty?.admission ||
				now - previous.at < LIVE_ADMISSION_INTERVAL_MS ||
				// Keep the full heartbeat, but skip an identical interim sample.
				previous.sample === sample)
		)
			return [];
		return [{ report, key, fingerprint, sample, at: now }];
	});
}

/**
 * One report at a time, off the tick: concurrent CLI children pushed each
 * other past the read deadline, and a slow report must not hold up answers.
 */
async function reportHealth(
	state: SupervisorHealthState,
	reports: {
		report: LocalDispatcherHealth;
		key: string;
		fingerprint: string;
		sample?: string;
		at: number;
	}[],
): Promise<void> {
	const clock = state.deps.now ?? (() => performance.now());
	for (const {
		report: { workspace, organization, ...report },
		key,
		fingerprint,
		sample,
		at,
	} of reports) {
		const started = clock();
		let attempts = 0;
		try {
			await retryRead(
				(timeoutMs) => {
					attempts++;
					return state.deps.read(
						[
							"--workspace",
							workspace,
							"--organization",
							organization,
							"work",
							"runner-health-record",
							"--input",
							JSON.stringify(report),
						],
						timeoutMs,
					);
				},
				{
					operation: "runner-health-record",
					budgetMs: HEALTH_REPORT_BUDGET_MS,
					attemptMs: DETAIL_TIMEOUT_MS,
					log: () => {},
					wait: state.deps.sleep,
				},
			);
			state.reportedHealth.set(key, { fingerprint, at, sample });
		} catch (error) {
			state.log(
				`dispatcher ${report.executor} health report failed after ${Math.round(clock() - started)} ms and ${attempts} attempt${attempts === 1 ? "" : "s"}: ${(error as Error).message?.slice(0, 200)}`,
			);
		}
	}
}

/** One quick report per organization; a miss is simply the next beat. */
export async function beat(state: SupervisorHealthState): Promise<void> {
	if (state.beating) return;
	state.beating = true;
	try {
		const now = state.now();
		const machineEvents = supervisorMachineEvents(state.deps.env, now);
		for (const {
			workspace,
			organization,
			...beatReport
		} of collectSupervisorBeats(state.deps.env, now)) {
			const report = machineEvents
				? {
						...beatReport,
						duty: {
							id: beatReport.lane,
							kind: "service" as const,
							state: "running" as const,
							observedAt: beatReport.observedAt,
							lastRunAt: null,
							lastExitAt: null,
							lastExitCode: null,
							lastExecutor: null,
							restartsLastHour: 0,
							retryAt: null,
							lastProblem: null,
							machineEvents,
						},
					}
				: beatReport;
			try {
				await state.deps.read(
					[
						"--workspace",
						workspace,
						"--organization",
						organization,
						"work",
						"runner-health-record",
						"--input",
						JSON.stringify(report),
					],
					DETAIL_TIMEOUT_MS,
				);
			} catch {
				// Silence is the signal; the log already records report failures.
			}
		}
	} finally {
		state.beating = false;
	}
}
