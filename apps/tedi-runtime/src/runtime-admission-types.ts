import type { RuntimeAdmission, AdmissionOwner } from "./runtime-admission";
import type { RuntimeAdmissionDb } from "@tedix/db/runtime-admission-store/store";

export interface FacetAdmissionCustody {
	parentPath: unknown[];
	facetName: string;
	identityName: string;
	objectId: string;
}
export interface AcceptedRuntimeTurn {
	owner: AdmissionOwner;
	runId: string;
	sessionKey: string;
	principalId: string;
	inputHash: string;
	requestHash: string;
	generation: number;
}

/** Shared state the admission verification helpers read; built once by RuntimeAdmissionDO. */
export interface AdmissionCtx {
	readonly storage: DurableObjectStorage;
	readonly db: RuntimeAdmissionDb;
	readonly owner: AdmissionOwner;
	readonly facetCustody?: FacetAdmissionCustody;
	readonly gate: RuntimeAdmission;
}
