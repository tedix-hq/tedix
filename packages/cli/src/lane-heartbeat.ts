import { isRecord } from "@tedix/api-contract/utils/is-record";
import { CliReadError } from "./hooks/cli-json-read";
import {
	defaultGatewayDeps,
	heartbeatTimeoutMs,
	laneGateway,
	type LaneGatewayDeps,
	type LeaseReceipt,
} from "./lane-gateway";
import { RUN_CALL_TIMEOUT_MS } from "./lane-steps";
import { isAttemptRefusal } from "./lease-renewer";
import { recordSessionScopeAsync } from "./session-scope";
import { withTimeout } from "./shared";
import { boardCall } from "./work-native";
import { isHeartbeatCredentialRejected } from "./work-attempt-control";

export {
	createLaneInspectionReporter,
	createLaneStepSender,
	runStepToolMissing,
} from "./lane-gateway";

function leaseCostMicros(receipt: LeaseReceipt): number | undefined {
	if (
		typeof receipt.costMicros === "number" &&
		Number.isFinite(receipt.costMicros) &&
		receipt.costMicros >= 0
	)
		return Math.round(receipt.costMicros);
	if (
		typeof receipt.estimatedCostUsd === "number" &&
		Number.isFinite(receipt.estimatedCostUsd) &&
		receipt.estimatedCostUsd >= 0
	)
		return Math.round(receipt.estimatedCostUsd * 1_000_000);
	return undefined;
}

/** How long a run's heartbeat tool resolution is reused before it is looked up again. */
const HEARTBEAT_RESOLUTION_TTL_MS = 6 * 60 * 60 * 1000;

export function createLaneHeartbeat(
	scope: string[],
	deps: LaneGatewayDeps = defaultGatewayDeps(),
) {
	// A check-in is one call to a tool that rarely changes. Reuse its
	// resolution so a catalog lookup never shares the check-in's deadline;
	// a schema refusal drops it and the next check-in looks it up again.
	const gateway = laneGateway(
		scope,
		deps,
		"runner-heartbeat",
		HEARTBEAT_RESOLUTION_TTL_MS,
	);
	const { workspace, organization } = gateway;
	const inFlight = new Map<string, Promise<{ expiresAt: string }>>();
	// Scope only routes this session's hooks. Write it in the background, one
	// write per Attempt, so a slow disk never delays any run's renewal.
	const scopeWrites = new Set<string>();

	async function renew(
		receipt: LeaseReceipt,
		attemptId: string,
		session: string,
		executorKey: string,
		timeoutMs: number,
	) {
		// `timeoutMs` is the check-in's own budget, counted from the moment it
		// is sent. A first connection or an expired catalog lookup has a
		// separate allowance before it, so it cannot use up the check-in's.
		const deadlineAt = Date.now() + 2 * timeoutMs;
		const id = receipt.itemId;
		const { connection, ctx } = await withTimeout(
			gateway.open(receipt, session, executorKey, deadlineAt),
			timeoutMs,
			"Heartbeat gateway connection timed out",
		);
		if (receipt.leaseRejected)
			throw new CliReadError("Attempt lease expired", "INVALID_LEASE");
		const { auth } = connection;
		const costMicros = leaseCostMicros(receipt);
		const touch = () =>
			boardCall(
				ctx,
				"work.heartbeat_work_attempt",
				{
					id,
					attemptId,
					...(costMicros === undefined ? {} : { costMicros }),
					...(receipt.runnerSample && { runnerSample: receipt.runnerSample }),
				},
				undefined,
				() => Date.now() + timeoutMs,
			);
		let result = await touch();
		if (
			result.error &&
			!receipt.leaseRejected &&
			!isAttemptRefusal(result.error, "heartbeat") &&
			auth.discardCredential &&
			isHeartbeatCredentialRejected(result.error)
		) {
			auth.discardCredential();
			result = await touch();
		}
		if (result.error) {
			connection.protocolSequence = {};
			throw new CliReadError(
				result.error.message,
				result.error.code,
				result.error.status,
			);
		}
		const expiresAt = isRecord(result.value)
			? result.value.expiresAt
			: undefined;
		const expiry = typeof expiresAt === "string" ? Date.parse(expiresAt) : NaN;
		if (typeof expiresAt !== "string" || !Number.isFinite(expiry))
			throw new Error("Heartbeat returned no valid lease expiry");
		if (expiry > Date.now() && !scopeWrites.has(attemptId)) {
			scopeWrites.add(attemptId);
			void recordSessionScopeAsync(
				{
					workspace,
					organization,
					workItemId: id,
					heldUntil: expiry,
				},
				{ TEDIX_AGENT_SESSION: session },
			).finally(() => scopeWrites.delete(attemptId));
		}
		return { expiresAt };
	}

	return (
		receipt: LeaseReceipt,
		timeoutMs = heartbeatTimeoutMs,
	): Promise<{ expiresAt: string }> => {
		const { attemptId, session, executorKey } = receipt;
		if (!attemptId || !session || !executorKey)
			return Promise.reject(
				new Error("Heartbeat requires an admitted Attempt and executor"),
			);
		const pending = inFlight.get(attemptId);
		if (pending) return pending;
		const renewal = renew(
			receipt,
			attemptId,
			session,
			executorKey,
			timeoutMs,
		).finally(() => {
			inFlight.delete(attemptId);
		});
		inFlight.set(attemptId, renewal);
		return renewal;
	};
}

/**
 * Pauses and resumes a run's Attempt under the run's own identity, so the
 * server keeps its holder, executor and session fence for the resume.
 */
export function createLaneAttemptControl(
	scope: string[],
	deps: LaneGatewayDeps = defaultGatewayDeps(),
) {
	const gateway = laneGateway(scope, deps, "runner-heartbeat");
	const call = async (
		tool: "work.pause_work_attempt" | "work.resume_work_attempt",
		receipt: LeaseReceipt,
		input: Record<string, unknown>,
	) => {
		const { attemptId, session, executorKey } = receipt;
		if (!attemptId || !session || !executorKey)
			throw new Error(
				"Pause and resume require an admitted Attempt and executor",
			);
		const deadlineAt = Date.now() + RUN_CALL_TIMEOUT_MS;
		const { connection, ctx } = await gateway.open(
			receipt,
			session,
			executorKey,
			deadlineAt,
		);
		const result = await boardCall(ctx, tool, {
			id: receipt.itemId,
			attemptId,
			...input,
		});
		if (result.error) {
			connection.protocolSequence = {};
			throw new CliReadError(
				result.error.message,
				result.error.code,
				result.error.status,
			);
		}
		return result.value;
	};
	return {
		pause: (receipt: LeaseReceipt, reason: string, workVersion: number) =>
			call("work.pause_work_attempt", receipt, {
				reason,
				expectedWorkItemVersion: workVersion,
			}),
		resume: (receipt: LeaseReceipt) =>
			call("work.resume_work_attempt", receipt, {}),
	};
}
