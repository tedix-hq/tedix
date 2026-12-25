import type {
	OrganizationAttemptClaimInput,
	OrganizationAttemptConfirmInput,
	OrganizationAttemptReleaseInput,
	OrganizationAttemptRuntime,
} from "@tedix/db/queries/durable-sqlite/organization-attempt-rpc";
import { attemptCall } from "./interaction-store-attempt-call";
import {
	claimLease,
	confirmLease,
	readLease,
	releaseLease,
	leaseHoldsSlot,
} from "./organization-attempt-lease";
import {
	readSessionState,
	recordSession,
	revokeSession,
} from "./organization-work-state";
import type {
	OrganizationAgentSessionIdentity,
	OrganizationWorkStateRuntime,
} from "@tedix/db/queries/durable-sqlite/organization-work-state-rpc";
import type { InteractionStorePilotHost } from "./organization-interaction-store";

/** First claim wins the fence; every other parallel claim is refused. */
export async function pilotAttemptClaim(
	host: InteractionStorePilotHost,
	input: OrganizationAttemptClaimInput,
): ReturnType<OrganizationAttemptRuntime["organizationAttemptClaim"]> {
	return attemptCall(host, input.orgId, async (sql, db) => {
		const held = readLease(sql, input.workItemId);
		let holderEnded = false;
		if (held && held.state === "active" && leaseHoldsSlot(held, input.now)) {
			// Another path may have ended or reaped the Attempt already.
			const { getRecordedWorkItemAttempt } =
				await import("@tedix/db/queries/work-items/attempt-reads");
			const { ACTIVE_ATTEMPT_STATES } =
				await import("@tedix/db/queries/work-items/factory-state");
			const recorded = await getRecordedWorkItemAttempt(db, {
				orgId: input.orgId,
				workItemId: input.workItemId,
				attemptId: held.attempt_id!,
			});
			holderEnded =
				!recorded ||
				!(ACTIVE_ATTEMPT_STATES as readonly string[]).includes(
					recorded.runtimeState,
				);
		}
		return { fence: claimLease(sql, input, holderEnded) };
	});
}

export async function pilotAttemptConfirm(
	host: InteractionStorePilotHost,
	input: OrganizationAttemptConfirmInput,
): ReturnType<OrganizationAttemptRuntime["organizationAttemptConfirm"]> {
	return attemptCall(host, input.orgId, async (sql) => {
		confirmLease(sql, input);
		return { confirmed: true as const };
	});
}

export async function pilotAttemptRelease(
	host: InteractionStorePilotHost,
	input: OrganizationAttemptReleaseInput,
) {
	const sql = host.store(input.orgId);
	return host.serialized(async () => ({ released: releaseLease(sql, input) }));
}

export async function pilotAgentSessionRecord(
	host: InteractionStorePilotHost,
	input: Parameters<
		OrganizationWorkStateRuntime["organizationAgentSessionRecord"]
	>[0],
): ReturnType<OrganizationWorkStateRuntime["organizationAgentSessionRecord"]> {
	return attemptCall(host, input.orgId, async (sql) => ({
		state: recordSession(sql, input),
	}));
}

export async function pilotAgentSessionRevoke(
	host: InteractionStorePilotHost,
	input: OrganizationAgentSessionIdentity & { now: string },
) {
	const sql = host.store(input.orgId);
	return host.serialized(async () => {
		revokeSession(sql, input);
		return { state: "revoked" as const };
	});
}

export async function pilotAgentSessionEntry(
	host: InteractionStorePilotHost,
	input: OrganizationAgentSessionIdentity,
) {
	const sql = host.store(input.orgId);
	return host.serialized(async () => {
		const state = readSessionState(sql, input);
		return { allowed: state === null || state === "active", state };
	});
}
