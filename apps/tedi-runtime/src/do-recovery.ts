import { withCoreStore } from "@tedix/db/core-store/scope";
import type { FiberRecoveryContext, FiberRecoveryResult } from "agents";
import { logTediRuntimeFailure } from "./runtime-failure-log";
import type { PiTelegram } from "./pi-telegram";
import {
	type WorkstationProvisioningCheckpoint,
	workstationProvisioningRecoveryInput,
} from "./workstation-provisioning";
import { WORKSTATION_PROVISION_FIBER_NAME } from "./workstation-provisioning-attempt";

interface StartupRecovery {
	waitUntil(promise: Promise<unknown>): void;
	ensureMaintenance(): Promise<boolean>;
	ensureLedgerRedrive(): Promise<void>;
	nativeTelegram(): Promise<Pick<PiTelegram, "recoverPending"> | null>;
	recoverPoppy(): Promise<void>;
}

/** Recovery runs after identity is loaded, outside the Agents startup gate. */
export function scheduleStartupRecovery(
	env: Cloudflare.Env,
	recovery: StartupRecovery,
): void {
	recovery.waitUntil(
		withCoreStore(
			env,
			async () => {
				if (await recovery.ensureMaintenance())
					recovery.waitUntil(recovery.ensureLedgerRedrive());
				const telegram = await recovery.nativeTelegram();
				if (telegram) recovery.waitUntil(telegram.recoverPending());
				await recovery.recoverPoppy();
			},
			recovery.waitUntil,
		).catch((error) =>
			logTediRuntimeFailure("tedi.runtime.startup_recovery_failed", error),
		),
	);
}

export async function recoverParentFiber(
	context: FiberRecoveryContext,
	recovery: {
		reconcileWorkstation(
			input: WorkstationProvisioningCheckpoint,
		): Promise<unknown>;
		recoverOtherFiber(): Promise<FiberRecoveryResult | undefined>;
	},
): Promise<FiberRecoveryResult | undefined> {
	if (
		context.name !== WORKSTATION_PROVISION_FIBER_NAME &&
		!context.name.startsWith(`${WORKSTATION_PROVISION_FIBER_NAME}:`)
	)
		return recovery.recoverOtherFiber();

	const input = workstationProvisioningRecoveryInput(context);
	if (!input) {
		return {
			error: "Workstation provisioning fiber has no persisted lease receipt",
			status: "error",
		};
	}
	try {
		const snapshot = await recovery.reconcileWorkstation(input);
		return { snapshot, status: "completed" };
	} catch (error) {
		return { error, snapshot: input, status: "error" };
	}
}
