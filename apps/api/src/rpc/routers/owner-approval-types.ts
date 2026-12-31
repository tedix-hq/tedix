import type { z } from "zod";
import type { SensitiveDataEgressApprovalSchema } from "@tedix/api-contract/schemas/sensitive-data-latch";
import type {
	RequestOwnerToolApprovalInputSchema,
	RequestOwnerToolApprovalResponseSchema,
} from "@tedix/api-contract/schemas/mcp-governance";
import type { getApprovalRequestById } from "@tedix/db/queries/approval-reads";
import type { getMemberByUserId } from "@tedix/db/queries/member-reads";
import type { getOrganizationById } from "@tedix/db/queries/organizations/records";
import type { BaseContext } from "../orpc";

export type OwnerApprovalInput = z.infer<
	typeof RequestOwnerToolApprovalInputSchema
>;
export type OwnerApprovalResponse = z.infer<
	typeof RequestOwnerToolApprovalResponseSchema
>;
export type OwnerApprovalOrganization = NonNullable<
	Awaited<ReturnType<typeof getOrganizationById>>
>;
export type OwnerApprovalRecord = NonNullable<
	Awaited<ReturnType<typeof getApprovalRequestById>>
>;

/** The Work and approver an agent's exact-call request is bound to. */
export interface RequestingAgentWork {
	workItemId: string | undefined;
	requestingAttemptId: string | undefined;
	requestingWorkVersion: number | undefined;
	requestingWorkScopeDigest: string | undefined;
	approverUserId: string | undefined;
}

/** The tedi whose own workspace chat call asks, and the chat it answers. */
export interface RequestingTedi {
	tediId: string;
	name: string;
	scopes: string[];
	workspaceId: string;
	conversationId: string;
}

/** Who is asking and where the approval is shown, after the caller checks. */
export interface OwnerApprovalCaller {
	egress: z.infer<typeof SensitiveDataEgressApprovalSchema> | null;
	requester: Awaited<ReturnType<typeof getMemberByUserId>>;
	workspaceConnection: boolean;
	organization: OwnerApprovalOrganization;
	origin: string;
}

/** Everything the later stages need about one request. */
export interface OwnerApprovalCall {
	context: BaseContext;
	input: OwnerApprovalInput;
	agent: RequestingAgentWork;
	tedi: RequestingTedi | undefined;
	caller: OwnerApprovalCaller;
	enrollment: boolean;
	requestingUserId: string;
	fingerprint: string;
	now: string;
	fingerprintFor: (call: { target: unknown; args: unknown }) => Promise<string>;
	approvalUrl: (id: string) => string;
}

/** The request is decided here, or the next stage continues. */
export type StageResult = OwnerApprovalResponse | undefined;

export function ownerApprovalUrl(
	origin: string,
	id: string,
	enrollment: boolean,
) {
	return `${origin.replace(/\/+$/, "")}/work?tab=needs-you&type=approvals&approval=${id}`;
}
