import type { MachineConnectionIdentity } from "./machine-connection-protocol";

const LEASE_KEY = "connection-lease";

type ConnectionLease = { epoch: number; reporterId: string; openedAt: number };

/** Move the local lease before registering its epoch with the claim store. */
export async function acquireMachineConnectionLease(
	kv: DurableObjectStorage["kv"],
	bindings: CloudflareEnv,
	identity: MachineConnectionIdentity,
): Promise<number | null> {
	const epoch = (kv.get<ConnectionLease>(LEASE_KEY)?.epoch ?? 0) + 1;
	kv.put(LEASE_KEY, {
		epoch,
		reporterId: identity.reporterId,
		openedAt: Date.now(),
	} satisfies ConnectionLease);

	const current = await registerLease(bindings, identity, epoch);
	return current && holdsMachineConnectionLease(kv, epoch) ? epoch : null;
}

async function registerLease(
	bindings: CloudflareEnv,
	identity: MachineConnectionIdentity,
	epoch: number,
): Promise<boolean> {
	const { organizationMachinePilot } = await import("./organization-machine");
	const pilot = organizationMachinePilot(bindings, identity.orgId);
	if (!pilot) {
		const [{ coreDb, withCoreStore }, { acquireSharedMachineLease }] =
			await Promise.all([
				import("@tedix/db/core-store/scope"),
				import("@tedix/db/queries/machines/polls"),
			]);
		return withCoreStore(bindings, () =>
			acquireSharedMachineLease(coreDb(bindings), { ...identity, epoch }),
		);
	}
	const { current } = await pilot.organizationMachineLeaseAcquire({
		orgId: identity.orgId,
		machineName: identity.machineName,
		epoch,
		reporterId: identity.reporterId,
		openedAt: Date.now(),
	});
	return current;
}

export function holdsMachineConnectionLease(
	kv: DurableObjectStorage["kv"],
	epoch: number | undefined,
): boolean {
	// When neither has an epoch, a socket opened before leases can still answer.
	return kv.get<ConnectionLease>(LEASE_KEY)?.epoch === epoch;
}
