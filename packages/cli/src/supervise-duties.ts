import type { MachineToolsDuty } from "./supervise-machine-tools";
import type { RunnerDuties } from "./supervise-runners";

/** Time for runners to leave for an installed CLI before the supervisor restarts. */
const UPDATE_WAIT_MS = 5 * 60_000;

interface SuperviseDutiesDeps {
	runners?: RunnerDuties;
	machineTools?: MachineToolsDuty;
	/** The CLI on disk once it is newer than this supervisor. */
	readInstalled: () => Promise<string | undefined>;
	/** Whether this supervisor can restart itself onto an installed CLI. */
	canRestart: () => boolean;
	/** Restarts the supervisor and leaves its processes to the next; false when it could not. */
	restart: () => boolean;
	/** The Tedix app that started this supervisor is gone. */
	appGone: () => boolean;
	paused: () => boolean;
	log: (line: string) => void;
	now?: () => number;
}

/**
 * The supervisor's checks of the runners and the machine tools, and the wait
 * for busy runners before it restarts onto a newer CLI. The runs those
 * runners finish need the machine tools, so these are checked all the while.
 */
export class SuperviseDuties {
	private stopped = false;
	private restarting = false;
	private restartDeadline: number | undefined;
	private observedUpgrade = false;
	private installed: string | undefined;
	private policyRefresh: Promise<void> | undefined;
	private pauseLogged = false;
	private replacing = false;

	constructor(private readonly deps: SuperviseDutiesDeps) {}

	private now() {
		return (this.deps.now ?? (() => performance.now()))();
	}

	private get halted() {
		return this.stopped || this.restarting;
	}

	private failed(error: unknown) {
		this.deps.log(`runners: tick failed: ${String(error).slice(0, 200)}`);
	}

	/** A newer CLI is installed: restart once the runners have left for it. */
	requestRestart() {
		if (
			this.stopped ||
			this.restartDeadline !== undefined ||
			!this.deps.canRestart() ||
			this.deps.appGone()
		)
			return;
		this.observedUpgrade = true;
		this.restartDeadline = this.now() + UPDATE_WAIT_MS;
		this.deps.log(
			"update: waiting up to five minutes for runners before restarting the supervisor",
		);
		this.tryRestart();
	}

	/** Keep serving when the supervisor could not be restarted. */
	restartFailed() {
		this.restarting = false;
		this.restartDeadline = undefined;
		this.deps.log("update: supervisor reload failed, resuming runner checks");
	}

	private tryRestart() {
		if (this.halted || this.restartDeadline === undefined) return;
		// A replacement supervisor retires runners on the old binary. Give
		// them time to leave voluntarily, including any not yet adopted. It
		// adopts the ones already started again on the new CLI, and the
		// machine tools on either.
		if (this.deps.runners?.waitingForUpdate(this.installed)) {
			if (this.now() < this.restartDeadline) return;
			this.deps.log(
				"update: five-minute wait ended, proceeding with supervisor restart",
			);
		}
		this.restarting = true;
		if (!this.deps.restart()) this.restartFailed();
	}

	/** The regular check. */
	async check(): Promise<void> {
		const { runners, machineTools, appGone, paused, log } = this.deps;
		try {
			const waitsForApp = appGone();
			// Nobody would start this supervisor again after a restart.
			if (waitsForApp) this.restartDeadline = undefined;
			this.installed = await this.deps.readInstalled();
			if (this.halted) return;
			// Before a restart too, so the next supervisor finds them running.
			machineTools?.tick(this.installed);
			// Paused by the person: no runner runs, the read-only machine tools do.
			const isPaused = paused();
			if (isPaused && !this.pauseLogged)
				log("runners: paused by the person; stopping runners");
			this.pauseLogged = isPaused;
			if (isPaused) runners?.pause();
			if (this.restartDeadline !== undefined) this.tryRestart();
			else if (this.installed && !this.observedUpgrade && !waitsForApp)
				this.requestRestart();
			if (this.halted || isPaused) return;
			this.policyRefresh ??= runners
				?.refreshPolicies()
				.catch((error) =>
					log(`runners: policy refresh failed: ${String(error).slice(0, 200)}`),
				)
				.then(() => {
					if (!this.halted && !paused()) runners.tick(this.installed);
				})
				.finally(() => {
					this.policyRefresh = undefined;
				})
				.catch((error) => this.failed(error));
		} catch (error) {
			this.failed(error);
		}
	}

	/**
	 * A runner or the machine tools that left for an update start again on the
	 * new CLI at once, also while the supervisor waits for a busy runner.
	 */
	async replace(): Promise<void> {
		const { runners, machineTools, paused } = this.deps;
		if (this.replacing) return;
		const runnerDue = runners?.replacementDue();
		const machineToolsDue = machineTools?.replacementDue();
		if (!runnerDue && !machineToolsDue) return;
		this.replacing = true;
		try {
			this.installed = await this.deps.readInstalled();
			if (this.halted) return;
			if (machineToolsDue) machineTools?.tick(this.installed);
			if (runnerDue && !paused()) runners?.tick(this.installed);
		} catch (error) {
			this.failed(error);
		} finally {
			this.replacing = false;
		}
	}

	/** Stops all of them, or with `leave` keeps them for the next supervisor to adopt. */
	stop({ leave = false } = {}) {
		this.stopped = true;
		if (leave || this.restarting) return;
		this.deps.runners?.stop();
		this.deps.machineTools?.stop();
	}
}
