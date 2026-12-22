import type { RuntimeAdmissionDb } from "@tedix/db/runtime-admission-store/store";
import type { RuntimeAdmission } from "./runtime-admission";

export type AdmissionState = "active" | "held" | "quarantined" | "retired";
export interface AdmissionOwner {
	tediId: string | null;
	orgId: string | null;
	objectId: string;
}
export interface AdmissionSnapshot {
	owner: AdmissionOwner;
	state: AdmissionState;
	generation: number;
	evidence: string | null;
	reason: string | null;
}
export interface TurnClaim {
	turnId: string;
	requestHash: string;
	generation: number;
	status: "running" | "completed";
	completion: string | null;
}
export interface AdmissionEvidence {
	owner: AdmissionOwner;
	digest: string;
	complete: boolean;
	unknown: number;
	nonterminal: number;
	/** Receipt reconciliation binds the original accepted claim, not the current epoch. */
	claim?: { turnId: string; requestHash: string; generation: number };
	terminal?: boolean;
}
export type VerificationAction =
	| "initialize"
	| "hold"
	| "release"
	| "retire"
	| "complete";
export type AdmissionVerifier = (
	action: VerificationAction,
	input: Readonly<Record<string, unknown>>,
) => AdmissionEvidence;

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
