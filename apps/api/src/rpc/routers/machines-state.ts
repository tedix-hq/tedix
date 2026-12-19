import {
	organizationMachinePilot,
	restoreOrganizationMachineState,
} from "../../services/organization-machine";
import { withOrg } from "../org-scope";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuthorization } from "../orpc-authorization";
import { machinesOs } from "./machines-implementer";
import { verifiedActiveUserMembership } from "./work-items-user-membership";

async function machineStateAdmin(context: BaseContext, orgId: string) {
	if (
		context.authType !== "user" ||
		typeof context.user?.sub !== "string" ||
		context.externalAgentPrincipalId
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Machine state is available only to a signed-in owner or admin",
		);
	const membership = await verifiedActiveUserMembership(context, orgId);
	if (membership.role !== "owner" && membership.role !== "admin")
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Only an organization owner or admin may use machine state",
		);
	return { id: membership.userId, admin: true };
}

export const exportStateProcedure = machinesOs.exportState
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"The handler requires a signed-in owner or admin of the organization",
			},
			"mcp:work.read",
		),
	)
	.use(withOrg)
	.handler(async ({ context }) => {
		const orgId = context.organizationId;
		await machineStateAdmin(context, orgId);
		const pilot = organizationMachinePilot(context.env, orgId);
		if (!pilot)
			throw createError(
				ErrorCodes.PRECONDITION_FAILED,
				"This organization does not keep machine state in its own store",
			);
		return pilot.organizationMachineStateExport({ orgId });
	});

export const restoreStateProcedure = machinesOs.restoreState
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"The handler requires a signed-in owner or admin of the organization",
			},
			"mcp:work.write",
		),
	)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;
		const actor = await machineStateAdmin(context, orgId);
		return restoreOrganizationMachineState(context.env, {
			orgId,
			restoreId: input.restoreId,
			actor,
			snapshot: input.snapshot,
		});
	});
