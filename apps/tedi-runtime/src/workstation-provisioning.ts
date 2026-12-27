/**
 * Durable workstation-provisioning reconcile engine.
 *
 * `open_computer` persists a lease receipt at the Tedi edge without
 * booting a Sandbox; the Agent DO then drives this reconcile-until-settled
 * loop inside a named durable fiber (`workstation-provisioning-attempt.ts`
 * owns the fiber identity/retry-key coordination). The DO keeps the fiber
 * wiring — `startFiber`, `onFiberRecovered`, fiber inspection — plus a thin
 * wrapper that resolves tedi identity; this module owns the poll loop
 * with its repo-sync stall settlement and liveness probe. Deps are
 * injected (env + resolved identity) in the same ports-injected idiom as the
 * other DO-extracted siblings (`repo-commit-drain.ts`, `chat-turn-steps.ts`).
 */

import { reconcileWorkstation } from "./workstation";
import { execWorkstation } from "./workstation-execution-tools";
import type { WorkstationStatusInput } from "./workstation-inputs";
import {
	unknownRecord,
	WORKSTATION_INSTALL_TERMINAL_POLLS,
	WORKSTATION_PROVISION_RECONCILE_INTERVAL_MS,
	WORKSTATION_PROVISION_RECONCILE_TIMEOUT_MS,
	WORKSTATION_REPO_SYNC_ADMISSION_POLLS,
	type WorkstationProvisioningCheckpoint,
	type WorkstationProvisioningDeps,
} from "./workstation-provisioning-status";

export {
	WORKSTATION_INSTALL_TERMINAL_POLLS,
	WORKSTATION_PROVISION_RECONCILE_INTERVAL_MS,
	WORKSTATION_PROVISION_RECONCILE_TIMEOUT_MS,
	WORKSTATION_REPO_SYNC_ADMISSION_POLLS,
	type WorkstationProvisioningCheckpoint,
	type WorkstationProvisioningDeps,
	type WorkstationProvisionSettleReason,
	workstationProvisioningRecoveryInput,
	workstationProvisioningStatusInput,
} from "./workstation-provisioning-status";

export async function waitForWorkstationReconcile(
	ms: number,
	signal?: AbortSignal,
): Promise<void> {
	if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
	await new Promise<void>((resolve, reject) => {
		let onAbort: (() => void) | undefined;
		const timer = setTimeout(() => {
			if (onAbort) signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		if (!signal) return;
		onAbort = () => {
			clearTimeout(timer);
			reject(new DOMException("Aborted", "AbortError"));
		};
		signal.addEventListener("abort", onAbort, { once: true });
	});
}

export async function reconcileWorkstationUntilSettled(
	deps: WorkstationProvisioningDeps,
	input: WorkstationStatusInput | WorkstationProvisioningCheckpoint,
	options: {
		checkpoint: (value: WorkstationProvisioningCheckpoint) => void;
		signal?: AbortSignal;
	},
): Promise<WorkstationProvisioningCheckpoint> {
	const startedAt = "startedAt" in input ? input.startedAt : Date.now();
	let attempt = "attempt" in input ? input.attempt : 0;
	let consecutiveMissingRepoExecutions = 0;
	let consecutiveTerminalInstallPolls = 0;

	while (true) {
		const checkpoint: WorkstationProvisioningCheckpoint = {
			...input,
			attempt,
			startedAt,
		};
		options.checkpoint(checkpoint);
		const result = await reconcileWorkstation(
			deps.env,
			deps.identity,
			checkpoint,
		);
		const record = unknownRecord(result);
		if (record?.ok === false) {
			// `/wake` reports a body that refused to start in `setupError`, not
			// `error`; this message is all a failed refresh fiber retains.
			throw new Error(
				typeof record.error === "string"
					? record.error
					: typeof record.setupError === "string" && record.setupError
						? `Workstation provisioning reconciliation failed: ${record.setupError}`
						: "Workstation provisioning reconciliation failed",
			);
		}
		const persistence = unknownRecord(record?.workstationPersistence);
		if (persistence?.status !== "persisted") {
			throw new Error(
				typeof persistence?.error === "string"
					? `Workstation provisioning persistence failed: ${persistence.error}`
					: "Workstation provisioning did not persist its reconciliation result",
			);
		}
		if (checkpoint.refreshId) {
			checkpoint.refreshReceipt = workstationRefreshReceipt(record ?? {});
			options.checkpoint(checkpoint);
		}
		const workstation = unknownRecord(record?.workstation);
		const bootstrap = unknownRecord(record?.bootstrap);
		const status = workstation?.status;
		if (
			record?.ready === true ||
			status === "ready" ||
			(status === "blocked" &&
				bootstrap?.nextAction !== "wait_for_repo_sync") ||
			status === "archived"
		) {
			const settled = { ...checkpoint, attempt: attempt + 1 };
			options.checkpoint(settled);
			return settled;
		}
		// Terminal install: the edge never auto-retries a failed/timed_out/
		// canceled install (self-bootstrap is scoped to "missing"), so once the
		// probe confirms one, no amount of polling makes this lease ready.
		// Without this settle the loop burned its full 30-minute ceiling and the
		// fiber ended in `error` — a state the successor predicate ignores — so
		// the lease sat `degraded`/`starting` forever with no legible outcome.
		const installStatus = bootstrap?.installStatus;
		if (
			installStatus === "failed" ||
			installStatus === "timed_out" ||
			installStatus === "canceled"
		) {
			consecutiveTerminalInstallPolls += 1;
			if (
				consecutiveTerminalInstallPolls >= WORKSTATION_INSTALL_TERMINAL_POLLS
			) {
				const settled: WorkstationProvisioningCheckpoint = {
					...checkpoint,
					attempt: attempt + 1,
					settleReason: {
						kind: "install_terminal",
						installStatus,
						lastBootstrapError:
							typeof bootstrap?.lastBootstrapError === "string"
								? bootstrap.lastBootstrapError
								: null,
					},
				};
				console.warn(
					"[workstation] provisioning settled on a terminal install — operator action required",
					{
						installStatus,
						lastBootstrapError: bootstrap?.lastBootstrapError ?? null,
						leaseId: checkpoint.leaseId,
						workstationId: checkpoint.workstationId ?? null,
					},
				);
				options.checkpoint(settled);
				return settled;
			}
		} else {
			consecutiveTerminalInstallPolls = 0;
		}
		if (
			status === "blocked" &&
			bootstrap?.nextAction === "wait_for_repo_sync"
		) {
			const repoSync = unknownRecord(record?.repoSync);
			const executionState = repoSync?.executionState;
			if (
				executionState === "admitting" ||
				executionState === "running" ||
				executionState === "terminal"
			) {
				consecutiveMissingRepoExecutions = 0;
			} else {
				consecutiveMissingRepoExecutions += 1;
			}
			if (
				consecutiveMissingRepoExecutions >=
				WORKSTATION_REPO_SYNC_ADMISSION_POLLS
			) {
				const probe = await probeWorkstationLiveness(deps, checkpoint);
				const settled: WorkstationProvisioningCheckpoint = {
					...checkpoint,
					attempt: attempt + 1,
					settleReason: {
						kind: "repo_sync_not_admitted",
						consecutiveMissingPolls: consecutiveMissingRepoExecutions,
						...probe,
					},
				};
				console.warn(
					"[workstation] repo clone was not admitted to Computer's retained execution registry",
					{
						consecutiveMissingPolls: consecutiveMissingRepoExecutions,
						leaseId: checkpoint.leaseId,
						probe: probe.probe,
						probeDetail: probe.probeDetail ?? null,
						workstationId: checkpoint.workstationId ?? null,
					},
				);
				options.checkpoint(settled);
				return settled;
			}
		} else {
			consecutiveMissingRepoExecutions = 0;
		}
		if (Date.now() - startedAt >= WORKSTATION_PROVISION_RECONCILE_TIMEOUT_MS) {
			throw new Error(
				`Workstation provisioning did not settle within ${WORKSTATION_PROVISION_RECONCILE_TIMEOUT_MS}ms`,
			);
		}
		attempt += 1;
		await waitForWorkstationReconcile(
			WORKSTATION_PROVISION_RECONCILE_INTERVAL_MS,
			options.signal,
		);
	}
}

/**
 * Bounded liveness probe for a lease stuck in `wait_for_repo_sync`: proves
 * whether the container still executes commands at all (and what the repos
 * dir contains) so the stall settle reason distinguishes a dead container
 * from a stuck sync. Deliberately raw `execWorkstation` — not the DO's
 * `execWorkstationTool` — so a diagnostic probe never records turn-bound
 * run evidence. Fail-soft: never throws.
 */
async function probeWorkstationLiveness(
	deps: WorkstationProvisioningDeps,
	input: WorkstationStatusInput,
): Promise<{ probe: "alive" | "unreachable"; probeDetail?: string }> {
	try {
		const result = await execWorkstation(
			deps.env,
			deps.identity,
			{
				command:
					"echo tedix-repo-sync-probe && ls /home/tedi/workstation/repos",
				leaseId: input.leaseId,
				timeoutMs: 20_000,
				workstationId: input.workstationId,
			},
			{ timeoutMs: 25_000 },
		);
		const record = unknownRecord(result);
		if (record?.ok === false) {
			return {
				probe: "unreachable",
				probeDetail:
					typeof record.error === "string"
						? record.error.slice(0, 300)
						: "exec failed",
			};
		}
		const stdout =
			typeof record?.stdout === "string" ? record.stdout.trim() : "";
		return {
			probe: "alive",
			...(stdout ? { probeDetail: stdout.slice(0, 300) } : {}),
		};
	} catch (error) {
		return {
			probe: "unreachable",
			probeDetail:
				error instanceof Error
					? error.message.slice(0, 300)
					: String(error).slice(0, 300),
		};
	}
}

/** Only readiness and repository identity cross the retained fiber boundary. */
function workstationRefreshReceipt(
	value: Record<string, unknown>,
): Record<string, unknown> {
	const pick = (v: unknown, keys: string[]) => {
		const r = unknownRecord(v) ?? {};
		return Object.fromEntries(
			keys.filter((k) => r[k] !== undefined).map((k) => [k, r[k]]),
		);
	};
	const repo = unknownRecord(value.repoSync);
	return {
		...pick(value, ["ok", "ready", "status", "error", "setupError"]),
		observedAt: new Date().toISOString(),
		readiness: pick(value.readiness ?? value.bootstrap, [
			"toolsReady",
			"repoReady",
		]),
		bootstrap: pick(value.bootstrap, [
			"depsReady",
			"installStatus",
			"installProcessId",
			"nextAction",
			"nextCommand",
			"lastBootstrapError",
		]),
		repoSync: {
			...pick(repo, [
				"configured",
				"status",
				"workdir",
				"error",
				"executionState",
				"executionId",
			]),
			treePreflight: pick(repo?.treePreflight, ["startSha"]),
		},
		workstationLease: pick(value.workstationLease, ["id", "status"]),
	};
}
