import "../utils/mcp-route-meta";
import "@orpc/openapi/extensions/route";
import { oc } from "@orpc/contract";
import { baseErrors } from "../errors";
import {
	CreateWorkApprovalProposalInputSchema,
	DecideWorkApprovalProposalInputSchema,
	ListWorkApprovalAuditInputSchema,
	ListWorkApprovalInboxInputSchema,
	ListWorkApprovalInboxResultSchema,
	WorkApprovalDecisionReceiptSchema,
	WorkApprovalProposalSchema,
} from "../schemas/work-approvals";
import * as z from "zod";

export const workApprovalsContract = oc
	.route({ tags: ["work-approvals"], prefix: "/work-approvals" })
	.errors(baseErrors)
	.router({
		propose: oc
			.route({
				mcp: { tool: "propose_work_approval", kind: "write" },
				method: "POST",
				path: "" as `/${string}`,
				summary: "Propose Work admission, acceptance or agent approval",
				successStatus: 201,
			})
			.input(CreateWorkApprovalProposalInputSchema)
			.output(WorkApprovalProposalSchema),

		decide: oc
			.route({
				mcp: { tool: "decide_work_approval", kind: "write" },
				method: "POST",
				path: "/{proposalId}/decision",
				summary: "Decide Work approval proposal",
			})
			.input(DecideWorkApprovalProposalInputSchema)
			.output(
				z.strictObject({
					proposal: WorkApprovalProposalSchema,
					decision: WorkApprovalDecisionReceiptSchema,
				}),
			),

		listInbox: oc
			.route({
				mcp: { tool: "list_work_approvals", kind: "read" },
				method: "GET",
				path: "" as `/${string}`,
				summary: "List Work approval inbox",
				description: "See the Work that is waiting for your approval.",
			})
			.input(ListWorkApprovalInboxInputSchema)
			.output(ListWorkApprovalInboxResultSchema),

		listAudit: oc
			.route({
				mcp: { tool: "list_work_approval_audit", kind: "read" },
				method: "GET",
				path: "/audit",
				summary: "List organization Work approval audit ledger",
			})
			.input(ListWorkApprovalAuditInputSchema)
			.output(ListWorkApprovalInboxResultSchema),
	});

export type WorkApprovalsContract = typeof workApprovalsContract;
