import type { WorkAttemptRunnerSample } from "@tedix/api-contract/schemas/work-agent-sessions";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { fileDiscoveryCache } from "./discovery-cache";
import { resolveExternalAgentAuth } from "./external-agent-credentials";
import { RUNNER_CREDENTIAL_EXCHANGE_MS } from "./external-agent-session-exchange";
import { CliReadError } from "./hooks/cli-json-read";
import { TedixHomeClient } from "./home-client";
import type { TedixHomeClientOptions } from "./home-client-options";
import { connectionNativeBootstrapCache } from "./native-bootstrap-cache";
import { recordSessionScopeAsync } from "./session-scope";
import { withTimeout } from "./shared";
import {
	RUN_CALL_TIMEOUT_MS,
	RUN_STEP_SEND_BUDGET_MS,
	RunStepsUnavailableError,
} from "./lane-steps";
import { isAttemptRefusal } from "./lease-renewer";
import { isHeartbeatCredentialRejected } from "./work-run-control";
import { boardCall } from "./work-native";
import { nativeCommands } from "./work-native-catalog";
import type { NativeToolContext } from "./work";

interface LeaseReceipt {
	leaseRejected?: boolean;
	itemId: string;
	attemptId?: string;
	session?: string;
	executorKey?: string;
	costMicros?: number;
	estimatedCostUsd?: number;
	runnerSample?: WorkAttemptRunnerSample;
}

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

const heartbeatTimeoutMs = 45_000;
/** How long a run's heartbeat tool resolution is reused before it is looked up again. */
const HEARTBEAT_RESOLUTION_TTL_MS = 6 * 60 * 60 * 1000;

type LaneGatewayDeps = {
	auth: typeof resolveExternalAgentAuth;
	fetch?: TedixHomeClientOptions["fetch"];
};

function selector(scope: string[], name: string): string {
	const index = scope.indexOf(name);
	const value = scope[index + 1];
	if (index < 0 || !value) throw new Error(`Missing ${name}`);
	return value;
}

/** One in-process gateway connection per admitted run, under its own identity. */
function laneGateway(
	scope: string[],
	deps: LaneGatewayDeps,
	trafficComponent: "runner-heartbeat" | "runner-steps",
	resolutionTtlMs?: number,
) {
	const workspace = selector(scope, "--workspace");
	const organization = selector(scope, "--organization");
	const discoveryCache = fileDiscoveryCache();
	const connections = new WeakMap<
		LeaseReceipt,
		Awaited<ReturnType<typeof connect>>
	>();

	async function connect(sessionKey: string, selector: string) {
		const auth = await deps.auth({
			workspace,
			organization,
			sessionKey,
			selector,
			sessionExchangeTimeoutMs: 15_000,
			reuseValidCredentialForMs: heartbeatTimeoutMs,
			lateIssuanceMs: RUNNER_CREDENTIAL_EXCHANGE_MS,
		});
		if (!auth.mcpUrl) throw new Error("The admitted executor has no gateway");
		const client = new TedixHomeClient({
			url: auth.mcpUrl,
			headers: auth.headers,
			credentialProvider: auth.credentialProvider,
			skipSharedGatewayCooldown: true,
			timeoutMs: heartbeatTimeoutMs,
			discoveryCache,
			fetch: deps.fetch,
			trafficComponent,
		});
		return {
			auth,
			client,
			protocolSequence: {},
			bootstrapCache: connectionNativeBootstrapCache(),
		};
	}

	/** The run's connection and a call context that ends at `deadlineAt`. */
	async function open(
		receipt: LeaseReceipt,
		session: string,
		executorKey: string,
		deadlineAt: number,
	) {
		let connection = connections.get(receipt);
		if (!connection) {
			connection = await connect(session, executorKey);
			connections.set(receipt, connection);
		}
		const { auth, client, protocolSequence, bootstrapCache } = connection;
		const ctx: NativeToolContext = {
			client,
			workspace,
			mcpUrl: auth.mcpUrl,
			bootstrapCache,
			nativeCacheScope: JSON.stringify([workspace, auth.source]),
		};
		nativeCommands.set(ctx, {
			deadlineAt,
			protocolSequence,
			...(resolutionTtlMs !== undefined && { resolutionTtlMs }),
		});
		return { connection, ctx };
	}

	return { workspace, organization, open };
}

const defaultGatewayDeps = (): LaneGatewayDeps => ({
	auth: resolveExternalAgentAuth,
});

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

/**
 * Sends a run's steps under the Attempt the run holds and returns the server's
 * answer, which carries the messages people sent to the run. A server without
 * the step tool is reported as RunStepsUnavailableError; anything else is a
 * failure the caller may retry.
 */
export function createLaneStepSender(
	scope: string[],
	deps: LaneGatewayDeps = defaultGatewayDeps(),
) {
	const gateway = laneGateway(scope, deps, "runner-steps");
	return async (
		receipt: LeaseReceipt,
		steps: Array<{
			seq: number;
			at: number;
			kind: string;
			text: string;
			choices?: string[];
		}>,
		appliedMessageIds: string[],
	): Promise<unknown> => {
		const { attemptId, session, executorKey } = receipt;
		if (!attemptId || !session || !executorKey)
			throw new Error("Run steps require an admitted Attempt and executor");
		// The worker watchdog bounds setup. Only the first actual append POST
		// starts the two slices for sending and replaying this batch.
		let deadlineAt = Date.now() + RUN_CALL_TIMEOUT_MS;
		const send = async (retry = false) => {
			const { connection, ctx } = await gateway.open(
				receipt,
				session,
				executorKey,
				deadlineAt,
			);
			if (receipt.leaseRejected)
				throw new CliReadError("Attempt lease expired", "INVALID_LEASE");
			const result = await boardCall(
				ctx,
				"work.append_work_attempt_steps",
				{
					id: receipt.itemId,
					attemptId,
					steps,
					...(appliedMessageIds.length ? { appliedMessageIds } : {}),
				},
				undefined,
				() => {
					if (retry) return deadlineAt;
					const sentAt = Date.now();
					deadlineAt = Math.min(deadlineAt, sentAt + RUN_STEP_SEND_BUDGET_MS);
					return sentAt + RUN_STEP_SEND_BUDGET_MS / 2;
				},
			);
			if (result.error) connection.protocolSequence = {};
			return result;
		};
		let result = await send();
		// A lost response can follow a committed append. The server deduplicates
		// step sequence numbers per Attempt, so replay the same batch and IDs.
		if (
			result.error &&
			!isAttemptRefusal(result.error, "step") &&
			/Native call deadline elapsed|Work native command deadline exceeded/i.test(
				result.error.message,
			) &&
			Date.now() < deadlineAt
		) {
			result = await send(true);
		}
		if (!result.error) return result.value;
		if (runStepToolMissing(result.error.message))
			throw new RunStepsUnavailableError(result.error.message.slice(0, 300));
		throw new CliReadError(
			result.error.message,
			result.error.code,
			result.error.status,
		);
	};
}

/**
 * Answers one repository inspection claim the run was handed with its step
 * report, under the same admitted Attempt identity. A stale or already
 * answered claim is refused by the server.
 */
export function createLaneInspectionReporter(
	scope: string[],
	deps: LaneGatewayDeps = defaultGatewayDeps(),
) {
	const gateway = laneGateway(scope, deps, "runner-steps");
	return async (
		receipt: LeaseReceipt,
		input: {
			inspectionId: string;
			result: unknown;
		},
	): Promise<void> => {
		const { attemptId, session, executorKey } = receipt;
		if (!attemptId || !session || !executorKey)
			throw new Error(
				"Inspection reports require an admitted Attempt and executor",
			);
		const { ctx } = await gateway.open(
			receipt,
			session,
			executorKey,
			Date.now() + RUN_STEP_SEND_BUDGET_MS,
		);
		if (receipt.leaseRejected)
			throw new CliReadError("Attempt lease expired", "INVALID_LEASE");
		const result = await boardCall(
			ctx,
			"work.report_attempt_repository_inspection",
			{
				id: receipt.itemId,
				attemptId,
				inspectionId: input.inspectionId,
				result: input.result,
			},
		);
		if (result.error)
			throw new CliReadError(
				result.error.message,
				result.error.code,
				result.error.status,
			);
	};
}

/** Whether a refusal says the server has no usable step tool for this login. */
export function runStepToolMissing(message: string): boolean {
	return /^(?:Error: )?(?:Unknown typed Work endpoint|Native Work (?:callable|endpoint|catalog description|descriptor|schema provenance)|Work native descriptor)/.test(
		message,
	);
}
