import { writeFile } from "node:fs/promises";
import type { WorkAttemptSchema } from "@tedix/api-contract/schemas/work-attempts";
import type { infer as Infer } from "zod";
import type { createLaneHeartbeat } from "./lane-heartbeat";
import { inDarkWake } from "./stored-session-renewal";
import {
	createLeaseRenewer,
	isAttemptRefusal,
	isMissingAgentSession,
	type LeaseRenewer,
} from "./lease-renewer";

export type LeaseReceipt = Parameters<
	ReturnType<typeof createLaneHeartbeat>
>[0];
export type LeaseState = {
	receipt: LeaseReceipt;
	heartbeatPath?: string;
	expiry?: number;
	spawned?: boolean;
};
export type LeaseEvent =
	| { kind: "renewed"; expiry: number }
	| { kind: "lost"; missingSession?: boolean }
	| { kind: "log"; event: string; detail: string }
	| { kind: "confirmed"; expiry: number };
export type Notify = (event: LeaseEvent) => void;
export type LeaseUpdate = Pick<LeaseState, "spawned"> &
	Pick<LeaseReceipt, "runnerSample">;

export function applyLeaseUpdate(state: LeaseState, update: LeaseUpdate) {
	if (update.spawned !== undefined) state.spawned = update.spawned;
	if (update.runnerSample) state.receipt.runnerSample = update.runnerSample;
}
export type LeaseWatch = (
	state: LeaseState,
	notify: Notify,
) => {
	update: (state: LeaseUpdate) => void;
	stop: (rejected?: boolean) => void;
};

const HEARTBEAT_CALL_BUDGET_MS = 15_000;
const INITIAL_HEARTBEAT_RETRY_MS = 2_000;
const MAX_HEARTBEAT_RETRY_MS = 15_000;

export function createLeaseWatch(
	renew: ReturnType<typeof createLaneHeartbeat>,
	latestAttempt: (
		id: string,
	) => Promise<
		| Pick<
				Infer<typeof WorkAttemptSchema>,
				"id" | "externalSessionKey" | "runtimeState" | "expiresAt"
		  >
		| undefined
	>,
	checkWake: () => boolean | Promise<boolean> = inDarkWake,
	timing?: { now?: () => number; wait?: (ms: number) => Promise<void> },
): LeaseWatch {
	// Every watch on this worker sees the same machine state. Share only
	// the pending probe so a burst of renewals starts one check.
	let waking: Promise<boolean> | undefined;
	const darkWake = () =>
		(waking ??= Promise.resolve(checkWake()).finally(() => {
			waking = undefined;
		}));
	const pendingHeartbeatWrites = new Set<string>();
	return (leaseState, notify) => {
		const { receipt } = leaseState;
		const now = timing?.now ?? Date.now;
		let { expiry, spawned } = leaseState;
		let lastLeaseCheck = now();
		let nextLeaseProbe = 0;
		let checking = false;
		let stopped = false;
		let retryDelayMs = INITIAL_HEARTBEAT_RETRY_MS;
		const emit: Notify = (event) => {
			if (stopped) return;
			// The runner can be too busy to read IPC. Publish successful renewals
			// here so the supervisor sees them even while the runner is blocked.
			const path = leaseState.heartbeatPath;
			if (
				path &&
				(event.kind === "renewed" || event.kind === "confirmed") &&
				!pendingHeartbeatWrites.has(path)
			) {
				// The supervisor only uses mtime. One pending write covers a burst
				// without making any watch wait for the filesystem.
				pendingHeartbeatWrites.add(path);
				void writeFile(path, String(now()), { mode: 0o600 })
					.catch(() => {})
					.finally(() => pendingHeartbeatWrites.delete(path));
			}
			notify(event);
		};
		const log = (event: string, detail: string) =>
			emit({ kind: "log", event, detail });
		const leaseLost = (reason?: string) => {
			emit({ kind: "lost", missingSession: isMissingAgentSession(reason) });
			stop();
		};
		const stop = () => {
			stopped = true;
			renewer.stop();
			if (check) clearInterval(check);
		};
		const confirmAttempt = async () => {
			const latest = await latestAttempt(receipt.itemId);
			const confirmed = Date.parse(latest?.expiresAt ?? "");
			if (
				latest &&
				latest.id === receipt.attemptId &&
				latest.externalSessionKey === receipt.session &&
				["queued", "running", "waiting", "retrying"].includes(
					latest.runtimeState,
				) &&
				confirmed > now()
			)
				return confirmed;
		};
		const checkLease = async () => {
			const at = now();
			if (at - lastLeaseCheck > 5_000)
				log(
					"lease-check-delayed",
					`Lease check delayed by ${at - lastLeaseCheck} ms`,
				);
			lastLeaseCheck = at;
			if (
				stopped ||
				!spawned ||
				checking ||
				expiry === undefined ||
				at < Math.max(expiry, nextLeaseProbe)
			)
				return;
			checking = true;
			try {
				if (await darkWake()) return;
				// A renewal may have reached the server even if its reply was lost.
				const confirmed = await confirmAttempt();
				if (expiry > now()) return;
				if (confirmed !== undefined) {
					expiry = confirmed;
					renewer.confirm(confirmed);
					emit({ kind: "confirmed", expiry });
				} else leaseLost();
			} catch (error) {
				if (await darkWake()) return;
				log("lease-check-failed", String(error));
				// An unavailable authority cannot confirm that this Attempt ended.
				nextLeaseProbe = now() + 10_000;
			} finally {
				checking = false;
			}
		};
		const check =
			expiry === undefined ? undefined : setInterval(checkLease, 1000);
		const renewer: LeaseRenewer = createLeaseRenewer({
			expiresAt: expiry,
			// Without a confirmed lease, keep the old minute cadence until the
			// first renewal answers; an expired one is probed the same way.
			firstDelayMs: expiry === undefined ? 60_000 : 0,
			now,
			wait: timing?.wait,
			onRenewed: (expiresAt) => {
				retryDelayMs = INITIAL_HEARTBEAT_RETRY_MS;
				expiry = expiresAt;
				emit({ kind: "renewed", expiry });
			},
			onLost: leaseLost,
			// An expired lease is not proof the Attempt ended: a dark wake
			// defers the check, and otherwise the renewal call lets the
			// server arbitrate before the watcher reports a loss.
			onExpired: async () => ((await darkWake()) ? 60_000 : "step"),
			step: async () => {
				if (await darkWake()) return { kind: "retry", delayMs: 60_000 };
				if (stopped) return { kind: "stop" };
				const startedAt = now();
				const remaining = (expiry ?? startedAt) - startedAt;
				// Leave room for another request inside the last confirmed lease.
				const timeoutMs =
					remaining > 0
						? Math.min(HEARTBEAT_CALL_BUDGET_MS, remaining / 2)
						: HEARTBEAT_CALL_BUDGET_MS;
				try {
					const renewed = await renew(receipt, timeoutMs);
					const renewedExpiry = Date.parse(renewed.expiresAt);
					// A reply without an expiry still proves the lease is held;
					// keep the last confirmed horizon rather than reporting loss.
					return {
						kind: "renewed",
						elapsedMs: now() - startedAt,
						expiresAt: Number.isFinite(renewedExpiry)
							? renewedExpiry
							: expiry !== undefined && expiry > now()
								? expiry
								: now() + 60_000,
					};
				} catch (error) {
					// A refused fence is final even after a timeout, during wake or
					// while a run is preparing or collecting proof without a child.
					const refused = isAttemptRefusal(error, "heartbeat");
					if (!refused && (await darkWake()))
						return { kind: "retry", delayMs: 60_000 };
					log("heartbeat-failed", String(error));
					if (refused) return { kind: "lost", reason: String(error) };
					const retryAt = now();
					const timeLeft = (expiry ?? retryAt) - retryAt;
					const delayMs =
						timeLeft > 0
							? Math.max(500, Math.min(retryDelayMs, timeLeft / 3))
							: retryDelayMs;
					retryDelayMs = Math.min(MAX_HEARTBEAT_RETRY_MS, retryDelayMs * 2);
					return {
						kind: "retry",
						delayMs,
					};
				}
			},
		});
		return {
			update: (state) => {
				applyLeaseUpdate(leaseState, state);
				spawned = leaseState.spawned;
			},
			stop,
		};
	};
}
