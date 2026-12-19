import {
	confirmComputerAcquisition,
	replaceComputerAcquisition,
	withAcquisitionLock,
} from "./computer-acquisition";
import {
	computerEnvironmentKey,
	type OpenContext,
} from "./computer-environment-context";
import { record } from "./computer-environment-receipts";
import type {
	ComputerEnvironment,
	ComputerEnvironmentStore,
} from "./computer-environment-types";

export const SHELL_CWD = "/home/tedi/workstation";

// Bound recovery so a persistent workstation failure cannot churn leases.
const MAX_AUTOMATIC_LEASE_RECOVERIES = 2;

export async function assertOpenScope(
	store: ComputerEnvironmentStore,
	key: string,
	context: OpenContext,
) {
	context.deadline.check();
	const [owner, generation] = await Promise.all([
		store.get<string>(computerEnvironmentKey(key, "owner")),
		store.get<string>(computerEnvironmentKey(key, "generation")),
	]);
	context.deadline.check();
	if (owner !== context.scopeOwner || generation !== context.generation)
		throw new Error("Computer acquisition owner or generation changed");
}

export async function confirmOpenLease(
	store: ComputerEnvironmentStore,
	key: string,
	context: OpenContext,
	preparation: ComputerEnvironment["preparation"],
	value: unknown,
) {
	const receipt = record(value);
	const rootId = receipt.leaseId;
	const nestedId = record(receipt.workstationLease).id;
	if (receipt.ok !== true) return;
	if (rootId !== undefined && nestedId !== undefined && rootId !== nestedId)
		throw new Error("Computer acquisition returned conflicting leases");
	const leaseId = rootId ?? nestedId;
	if (typeof leaseId !== "string" || !leaseId.trim())
		throw new Error("Computer acquisition lacks a confirmed lease");
	await withAcquisitionLock(store, key, async () => {
		await assertOpenScope(store, key, context);
		if (context.confirmed && context.confirmed.leaseId !== leaseId)
			throw new Error("Computer acquisition returned conflicting leases");
		const environment: ComputerEnvironment = {
			leaseId,
			workstationId:
				typeof receipt.workstationId === "string"
					? receipt.workstationId
					: undefined,
			cwd: SHELL_CWD,
			preparation,
			ready: false,
			openedAt: Date.now(),
		};
		context.deadline.check();
		await store.put(key, environment);
		context.deadline.check();
		if (context.intent)
			await confirmComputerAcquisition(store, context.intent, environment);
		context.deadline.check();
		context.confirmed = environment;
	});
}

/**
 * Retain the dead lease and let the next acquire open a fresh one. Without
 * replacement, later delegations would keep selecting the dead lease and
 * replaying its last readiness error (which can misidentify the cause).
 */
export async function prepareLeaseReplacement(
	store: ComputerEnvironmentStore,
	key: string,
	prior: ComputerEnvironment,
	failure: { leaseStatus: string; bodyError: string | null },
	context: OpenContext,
): Promise<Record<string, unknown> | undefined> {
	return withAcquisitionLock(store, key, async () => {
		await assertOpenScope(store, key, context);
		const recoveryKey = computerEnvironmentKey(key, "recoveries");
		const attempts = (await store.get<number>(recoveryKey)) ?? 0;
		if (attempts >= MAX_AUTOMATIC_LEASE_RECOVERIES) {
			return {
				ok: false,
				ready: false,
				blockedLeaseId: prior.leaseId,
				blockedLeaseStatus: failure.leaseStatus,
				recoveryAttempts: attempts,
				bodyError: failure.bodyError,
				error:
					`Computer lease ${prior.leaseId} is ${failure.leaseStatus}, and ${attempts} automatic replacement lease(s) for this task also failed. ` +
					`This is a workstation lease problem, not a missing credential. The last message from the body was: ${failure.bodyError ?? "none"}`,
			};
		}
		context.deadline.check();
		const generation = `computer-${crypto.randomUUID()}`;
		// Clear the current call's confirmed proof before changing the selection.
		context.confirmed = undefined;
		if (context.intent)
			context.intent = await replaceComputerAcquisition(
				store,
				context.intent,
				generation,
			);
		context.deadline.check();
		// Keep the old lease's files and receipts without passing them to its replacement.
		await store.put(`${key}:retained:${prior.leaseId}`, {
			environment: prior,
			status: failure.leaseStatus,
			retainedAt: Date.now(),
		});
		const generationKey = computerEnvironmentKey(key, "generation");
		await store.delete(generationKey);
		await store.delete(key);
		context.deadline.check();
		context.generation = generation;
		await store.put(generationKey, generation);
		context.deadline.check();
		await store.put(recoveryKey, attempts + 1);
		context.retained ??= {
			leaseId: prior.leaseId,
			leaseStatus: failure.leaseStatus,
		};
		return undefined;
	});
}
