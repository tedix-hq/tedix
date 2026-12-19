import type {
	AcquisitionDeadline,
	ComputerAcquisition,
} from "./computer-acquisition";
import type {
	AcquisitionWorkAuthority,
	ComputerEnvironment,
} from "./computer-environment-types";
import type { workstationPreparationObservation } from "./workstation-provisioning-attempt";

export interface OpenContext {
	initialStatus?: Record<string, unknown>;
	lastObservation?: ReturnType<typeof workstationPreparationObservation>;
	refreshNative?: boolean;
	deadline: AcquisitionDeadline;
	generation?: string;
	intent?: ComputerAcquisition;
	confirmed?: ComputerEnvironment;
	replay?: boolean;
	scopeOwner?: string;
	retained?: { leaseId: string; leaseStatus: string };
	work?: AcquisitionWorkAuthority | null;
}

type ComputerEnvironmentKey =
	| "owner"
	| "generation"
	| "recoveries"
	| "repositoryFailed";

export const computerEnvironmentKey = (
	scopeKey: string,
	suffix: ComputerEnvironmentKey,
) => `${scopeKey}:${suffix}`;
