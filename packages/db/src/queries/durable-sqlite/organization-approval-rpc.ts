import type {
	DecideWorkApprovalParams,
	listWorkApprovalInbox,
	readWorkApprovalReceipt,
} from "../work-items/approvals";
import type { WorkControlError } from "../work-items/factory-validation";

export type WorkApprovalReceipt = NonNullable<
	Awaited<ReturnType<typeof readWorkApprovalReceipt>>
>;
export type WorkApprovalInboxInput = Parameters<
	typeof listWorkApprovalInbox
>[1];
export type WorkApprovalInboxPage = Awaited<
	ReturnType<typeof listWorkApprovalInbox>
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
}
