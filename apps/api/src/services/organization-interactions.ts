import {
	isCoordinationPilotRequest,
	type OrganizationInteractionRuntime,
} from "@tedix/db/queries/durable-sqlite/organization-interaction-rpc";
import type { WorkInteraction } from "@tedix/db/schema/work-factory";
import type { OrganizationApprovalRuntime } from "@tedix/db/queries/durable-sqlite/organization-approval-rpc";
import { createError, ErrorCodes } from "../rpc/orpc";

export function organizationInteractionPilotEnabled(
	bindings: object,
	orgId: string,
) {
	return (
		(bindings as { ORGANIZATION_INTERACTION_PILOT?: string })
			.ORGANIZATION_INTERACTION_PILOT === orgId
	);
}

export function organizationInteractionPilot(
	bindings: object,
	request: WorkInteraction,
) {
	const env = bindings as {
		ORGANIZATION_INTERACTION_PILOT?: string;
		WORKSPACE_RUNTIME?: OrganizationInteractionRuntime;
	};
	if (
		!organizationInteractionPilotEnabled(bindings, request.orgId) ||
		!isCoordinationPilotRequest(request)
	)
		return undefined;
	if (!env.WORKSPACE_RUNTIME)
		throw createError(
			ErrorCodes.SERVICE_UNAVAILABLE,
			"Organization interaction runtime is unavailable",
		);
	return env.WORKSPACE_RUNTIME;
}

export function organizationApprovalPilot(bindings: object, orgId: string) {
	if (!organizationInteractionPilotEnabled(bindings, orgId)) return undefined;
	const { WORKSPACE_RUNTIME } = bindings as {
		WORKSPACE_RUNTIME?: OrganizationApprovalRuntime;
	};
	if (!WORKSPACE_RUNTIME)
		throw createError(
			ErrorCodes.SERVICE_UNAVAILABLE,
			"Organization approval runtime is unavailable",
		);
	return WORKSPACE_RUNTIME;
}
