/** Manages tedi ↔ app authorization via Descope FGA. */
import { implement } from "@orpc/server";
import { tediAppAssignmentsContract } from "@tedix/api-contract/contracts/tedi-app-assignments";
import { withOrg } from "../org-scope";
import type { BaseContext } from "../orpc";
import { AUTHZ } from "../orpc-authorization";
import { withAuth } from "../orpc-forwarded-identity";
import {
	previewManagedByTedi,
	reconcileManagedByTedi,
} from "./assignment-managed";
import {
	mcpAccessHealthProcedure,
	repairMcpAccessBatchProcedure,
	runMcpAccessHealthWorkflowProcedure,
	validateMcpAccessBatchProcedure,
	validateMcpAccessProcedure,
} from "./assignment-mcp-access";
import {
	createAssignment,
	deleteAssignment,
	updateAssignmentRole,
} from "./assignment-mutations";
import {
	listByApp,
	listByTedi,
	listFgaRelationsByApp,
	listFgaRelationsByTedi,
} from "./assignment-reads";

const assignmentsOs = implement(
	tediAppAssignmentsContract,
).$context<BaseContext>();
const authedOs = assignmentsOs.use(withAuth);

const createAssignmentProcedure = authedOs.create
	.use(AUTHZ.tedisWrite)
	.use(withOrg)
	.handler(createAssignment);

const deleteAssignmentProcedure = authedOs.delete
	.use(AUTHZ.tedisWrite)
	.use(withOrg)
	.handler(deleteAssignment);

const updateRoleProcedure = authedOs.updateRole
	.use(AUTHZ.tedisWrite)
	.use(withOrg)
	.handler(updateAssignmentRole);

export const tediAppAssignmentsContractRouter = assignmentsOs.router({
	listByApp,
	listByTedi,
	listFgaRelationsByApp,
	listFgaRelationsByTedi,
	previewManagedByTedi,
	reconcileManagedByTedi,
	validateMcpAccess: validateMcpAccessProcedure,
	validateMcpAccessBatch: validateMcpAccessBatchProcedure,
	repairMcpAccessBatch: repairMcpAccessBatchProcedure,
	mcpAccessHealth: mcpAccessHealthProcedure,
	runMcpAccessHealthWorkflow: runMcpAccessHealthWorkflowProcedure,
	create: createAssignmentProcedure,
	delete: deleteAssignmentProcedure,
	updateRole: updateRoleProcedure,
});
