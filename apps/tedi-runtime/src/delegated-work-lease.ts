import {
	type Binding,
	type LeaseClient,
	authorityLostReason,
	boundTerminalState,
	isStaleBoundHeartbeat,
	isTransientHeartbeatFailure,
	readBoundAttempt,
	SELF_SETTLED_ATTEMPT_STATES,
} from "./delegated-work-lease-attempt";
import {
	delegatedWorkLeaseKey,
	delegatedWorkLeaseRenewalKey,
	delegatedWorkLeaseTerminalKey,
} from "./delegated-work-lease-keys";
import {
	DELEGATED_WORK_LEASE_RENEWAL_DEADLINE_MS,
	type DelegatedWorkLeaseRenewal,
	DelegatedWorkflowIdentityError,
} from "./delegated-work-lease-renewal";

export interface DelegatedWorkLeaseDeps {
	storage: Pick<DurableObjectStorage, "get" | "put" | "delete">;
	getClient: () => Promise<LeaseClient | null>;
	tediId: string;
	isSettled: () => boolean;
	assertActive: () => Promise<void>;
	/** Arm the durable renewal alarm for this run. */
	arm: () => Promise<void>;
	now?: () => number;
	/** Status reads and continuations may never reuse a self-settled Attempt. */
	requireActiveAttempt?: boolean;
	/** A returned pending segment still owns its exact renewal alarm. */
	keepRenewal?: (result: unknown) => boolean;
}

/** Own the exact Work fence for this run, renewed by a durable alarm. */
export async function withDelegatedWorkLease<T>(
	input: {
		runId: string;
		workflowInstanceId?: string;
		sessionKey: string;
		workItemId?: string;
		homeRunId?: string;
	},
	deps: DelegatedWorkLeaseDeps,
	operation: () => Promise<T>,
): Promise<T> {
	if (!input.workItemId || !input.homeRunId) return operation();
	await deps.assertActive();
	if (await deps.storage.get(delegatedWorkLeaseTerminalKey(input.runId)))
		throw new Error("Delegated workflow is terminal");
	const renewalKey = delegatedWorkLeaseRenewalKey(input.runId);
	const priorRenewal =
		await deps.storage.get<DelegatedWorkLeaseRenewal>(renewalKey);
	if (
		priorRenewal?.workflowInstanceId &&
		input.workflowInstanceId &&
		priorRenewal.workflowInstanceId !== input.workflowInstanceId
	)
		throw new DelegatedWorkflowIdentityError(
			"Delegated workflow mapping changed",
		);
	const client = await deps.getClient();
	if (!client) throw new Error("Delegated Work lease client is unavailable");
	const key = delegatedWorkLeaseKey(input.runId);
	let binding = await deps.storage.get<Binding>(key);
	if (!binding) {
		let cursor: { at: string; id: string } | undefined;
		const matches = [];
		do {
			const page = await client.listWorkAttempts({
				workItemId: input.workItemId,
				cursor,
			});
			matches.push(
				...page.data.filter(
					(attempt) =>
						attempt.runId === input.runId &&
						attempt.executorType === "tedi" &&
						attempt.executorId === deps.tediId &&
						attempt.runtimeState === "running",
				),
			);
			cursor = page.nextCursor ?? undefined;
		} while (cursor);
		if (matches.length !== 1)
			throw new Error("Delegated run has no unique active Work Attempt");
		binding = { workItemId: input.workItemId, attemptId: matches[0]!.id };
		// Retain across retries: a replacement attempt is never a new authority
		// for this same run, even if the previous heartbeat failed.
		await deps.storage.put(key, binding);
	}
	if (binding.workItemId !== input.workItemId)
		throw new Error("Delegated Work binding changed");
	const bound = binding;
	await deps.assertActive();
	// The entry heartbeat is the authority check: a run whose Attempt is gone
	// must not execute at all.
	let released = false;
	try {
		if (!deps.isSettled()) {
			await client.heartbeatWorkAttempt(bound);
		}
	} catch (error) {
		if (isTransientHeartbeatFailure(error)) throw error;
		// A workflow re-drive after the turn settled its own Work finds a terminal
		// Attempt. The Work is done; let the re-drive finish the reply instead of
		// failing the run forever on its own completed settlement.
		const staleHeartbeat = isStaleBoundHeartbeat(error, bound);
		const attempt =
			!deps.requireActiveAttempt || staleHeartbeat
				? await readBoundAttempt(client, bound)
				: undefined;
		const state =
			attempt?.executorId === deps.tediId
				? boundTerminalState(
						attempt,
						bound,
						input.runId,
						deps.now?.() ?? Date.now(),
					)
				: null;
		if (
			!deps.requireActiveAttempt &&
			state &&
			SELF_SETTLED_ATTEMPT_STATES.has(state)
		) {
			released = true;
		} else {
			if (!staleHeartbeat || attempt === null || state)
				await deps.storage.delete(renewalKey);
			if (staleHeartbeat && state) {
				// Only this local typed error plus fresh exact-row evidence earns the
				// marker that survives RPC serialization into the Workflow catch.
				throw new Error(authorityLostReason(bound, input.runId, state));
			}
			throw error;
		}
	}
	if (released) {
		await deps.storage.delete(renewalKey);
	} else {
		const existing =
			await deps.storage.get<DelegatedWorkLeaseRenewal>(renewalKey);
		if (
			existing?.workflowInstanceId &&
			input.workflowInstanceId &&
			existing.workflowInstanceId !== input.workflowInstanceId
		)
			throw new DelegatedWorkflowIdentityError(
				"Delegated workflow mapping changed",
			);
		if (
			existing &&
			(deps.now?.() ?? Date.now()) - existing.armedAt >=
				DELEGATED_WORK_LEASE_RENEWAL_DEADLINE_MS
		) {
			await deps.storage.delete(renewalKey);
			throw new Error(
				"computer_continuation_failed: Work renewal deadline exceeded",
			);
		}
		await deps.storage.put<DelegatedWorkLeaseRenewal>(renewalKey, {
			attemptId: bound.attemptId,
			armedAt: existing?.armedAt ?? deps.now?.() ?? Date.now(),
			runId: input.runId,
			workflowInstanceId:
				existing?.workflowInstanceId ?? input.workflowInstanceId,
			sessionKey: input.sessionKey,
			workItemId: bound.workItemId,
		});
		await deps.arm();
	}
	if (await deps.storage.get(delegatedWorkLeaseTerminalKey(input.runId))) {
		await deps.storage.delete(renewalKey);
		throw new Error("Delegated workflow is terminal");
	}
	await deps.assertActive();
	const result = await operation();
	// Release only on a produced answer. A THROWN turn is a re-drive, not an
	// ending: the workflow's `facet-turn` retry backs off up to 240s against a
	// 300s lease, so clearing renewal here would reopen the same expiry window
	// this alarm exists to close. Everything that genuinely ends the run —
	// settlement, the terminal failure notice, a cancel — stops the alarm from
	// inside `renewDelegatedWorkLease`.
	if (!deps.keepRenewal?.(result)) await deps.storage.delete(renewalKey);
	await deps.assertActive();
	return result;
}
