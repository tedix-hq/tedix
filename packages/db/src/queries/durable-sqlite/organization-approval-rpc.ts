import type { listWorkApprovalInbox } from "../work-items/approval-reads";
import type {
	DecideWorkApprovalParams,
	readWorkApprovalReceipt,
} from "../work-items/approvals";
import type { WorkControlError } from "../work-items/factory-validation";
import type { TediApprovalRequest } from "../../schema/approvals";

export type WorkApprovalReceipt = NonNullable<
	Awaited<ReturnType<typeof readWorkApprovalReceipt>>
>;
export type WorkApprovalInboxInput = Parameters<
	typeof listWorkApprovalInbox
>[1];
export type WorkApprovalInboxPage = Awaited<
	ReturnType<typeof listWorkApprovalInbox>
>;
export type TediApprovalProposalPayload = Pick<
	TediApprovalRequest,
	"id" | "payload"
>;

export interface OrganizationApprovalRuntime {
	organizationApprovalDecide(
		input: DecideWorkApprovalParams,
	): Promise<
		| { receipt: WorkApprovalReceipt }
		| { error: { code: WorkControlError["code"]; message: string } }
	>;
	organizationApprovalInbox(
		input: WorkApprovalInboxInput,
	): Promise<WorkApprovalInboxPage>;
	organizationTediApprovalPayloads(
		orgId: string,
		proposals: TediApprovalProposalPayload[],
	): Promise<TediApprovalProposalPayload[]>;
}
