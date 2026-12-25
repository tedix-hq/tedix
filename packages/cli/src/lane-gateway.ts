import type { WorkAttemptRunnerSample } from "@tedix/api-contract/schemas/work-agent-sessions";
import { fileDiscoveryCache } from "./discovery-cache";
import { resolveExternalAgentAuth } from "./external-agent-credentials";
import { RUNNER_CREDENTIAL_EXCHANGE_MS } from "./external-agent-session-exchange";
import { CliReadError } from "./hooks/cli-json-read";
import { TedixHomeClient } from "./home-client";
import type { TedixHomeClientOptions } from "./home-client-options";
import { connectionNativeBootstrapCache } from "./native-bootstrap-cache";
import {
	RUN_CALL_TIMEOUT_MS,
	RUN_STEP_SEND_BUDGET_MS,
	RunStepsUnavailableError,
} from "./lane-steps";
import { isAttemptRefusal } from "./lease-renewer";
import { boardCall } from "./work-native";
import { nativeCommands } from "./work-native-catalog";
import type { NativeToolContext } from "./work";

export interface LeaseReceipt {
	leaseRejected?: boolean;
	itemId: string;
	attemptId?: string;
	session?: string;
	executorKey?: string;
	costMicros?: number;
	estimatedCostUsd?: number;
	runnerSample?: WorkAttemptRunnerSample;
}

export const heartbeatTimeoutMs = 45_000;

export type LaneGatewayDeps = {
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
export function laneGateway(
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
			urgent: true,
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

export const defaultGatewayDeps = (): LaneGatewayDeps => ({
	auth: resolveExternalAgentAuth,
});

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
