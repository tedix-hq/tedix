import { sha256Hex } from "@tedix/worker-kit/crypto";

export interface ParentServiceOperation {
	operationId: string;
	kind: "maintenance" | "telegram";
	requestHash: string;
	sessionKey?: string;
	scheduledAt?: number;
	input: Record<string, unknown>;
}
export type ParentServiceClaim = { generation: number } | null;
export interface ParentServiceAdmissionHost {
	assertRuntimeActive(): Promise<void>;
	admitAccepted(operation: ParentServiceOperation): Promise<ParentServiceClaim>;
	assertOriginal(
		operation: ParentServiceOperation,
		claim: ParentServiceClaim,
	): Promise<void>;
	assertActive(
		operation: ParentServiceOperation,
		claim: ParentServiceClaim,
	): Promise<void>;
	completeOriginal(
		operation: ParentServiceOperation,
		claim: ParentServiceClaim,
		receipt: { terminal: "completed"; receiptHash: string },
	): Promise<void>;
}
export async function digest(value: unknown): Promise<string> {
	return await sha256Hex(new TextEncoder().encode(JSON.stringify(value)));
}
export interface AcceptedServiceOperation {
	operation: ParentServiceOperation;
	claim: ParentServiceClaim;
}
