import type { OrganizationApprovalPolicy } from "@tedix/api-contract/utils/organization-approval-policy";
import { WorkControlError, type requireWorkItem } from "./factory-validation";
import type {
	buildApplicableEnvelopesStatement,
	buildRequirementsStatement,
} from "./admission-statements";

export type WorkAdmissionRejectionCode =
	| "not_accepted"
	| "purpose_blocked"
	| "dependencies_blocked"
	| "capability_blocked"
	| "approval_blocked"
	| "task_contract_blocked"
	| "resource_blocked"
	| "budget_blocked"
	| "already_running"
	| "evaluation_required"
	| "stale_specification";
export const WORK_ADMISSION_RESOURCE_REQUIREMENT_CAP = 500;
export const WORK_ADMISSION_BUDGET_ENVELOPE_CAP = 1000;

export class WorkAdmissionError extends WorkControlError {
	constructor(
		readonly rejectionCode: WorkAdmissionRejectionCode,
		message: string,
	) {
		super("NOT_ELIGIBLE", message);
		this.name = "WorkAdmissionError";
	}
}
/**
 * An admission specification that references resource keys with no enabled
 * pool in the organization. Pools are owner-registered; a specification never
 * creates one, so the caller gets the exact missing keys back.
 */
export class WorkAdmissionSpecificationError extends WorkControlError {
	constructor(readonly missingResourceKeys: string[]) {
		super(
			"NOT_ELIGIBLE",
			`No enabled resource pool for ${missingResourceKeys.join(", ")}`,
		);
		this.name = "WorkAdmissionSpecificationError";
	}
}
export interface EvaluateWorkAdmissionParams {
	id: string;
	orgId: string;
	workItemId: string;
	expectedWorkItemVersion: number;
	expectedAdmissionSpecRevision: string;
	executorType: "human" | "tedi" | "external_agent";
	executorId: string;
	executorSessionId?: string;
	externalSessionKey?: string;
	maxCostMicros?: number | null;
	leaseTtlMs: number;
	now: string;
}
export type PreviewWorkAdmissionParams = Omit<
	EvaluateWorkAdmissionParams,
	"id" | "leaseTtlMs"
>;

export type Eligibility = {
	approvalPolicy?: OrganizationApprovalPolicy;
	item: Awaited<ReturnType<typeof requireWorkItem>>;
	requirements: Awaited<ReturnType<typeof buildRequirementsStatement>>;
	envelopes: Awaited<ReturnType<typeof buildApplicableEnvelopesStatement>>;
	rejection?: { code: WorkAdmissionRejectionCode; reason: string };
};

export type Checked<T> =
	| { refusal: Eligibility }
	| ({ refusal?: undefined } & T);
