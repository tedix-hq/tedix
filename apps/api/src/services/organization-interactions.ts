import {
	isCoordinationPilotRequest,
	type OrganizationInteractionRuntime,
} from "@tedix/db/queries/durable-sqlite/organization-interaction-rpc";
import type { WorkInteraction } from "@tedix/db/schema/work-factory";
import type { OrganizationApprovalRuntime } from "@tedix/db/queries/durable-sqlite/organization-approval-rpc";
import type {
	OrganizationAttemptError,
	OrganizationAttemptResult,
	OrganizationAttemptRuntime,
} from "@tedix/db/queries/durable-sqlite/organization-attempt-rpc";
import {
	WorkAdmissionError,
	WorkAdmissionSpecificationError,
	type WorkAdmissionRejectionCode,
} from "@tedix/db/queries/work-items/admissions";
import { WorkFactoryError } from "@tedix/db/queries/work-items/factory-state";
import { WorkControlError } from "@tedix/db/queries/work-items/factory-validation";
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

export function organizationAttemptPilot(bindings: object, orgId: string) {
	if (!organizationInteractionPilotEnabled(bindings, orgId)) return undefined;
	const { WORKSPACE_RUNTIME } = bindings as {
		WORKSPACE_RUNTIME?: OrganizationAttemptRuntime;
	};
	if (!WORKSPACE_RUNTIME)
		throw createError(
			ErrorCodes.SERVICE_UNAVAILABLE,
			"Organization Attempt runtime is unavailable",
		);
	return WORKSPACE_RUNTIME;
}

/** Return the value, or rebuild the typed error the pilot store refused with. */
export function unwrapOrganizationAttempt<T>(
	result: OrganizationAttemptResult<T>,
): T {
	if ("ok" in result) return result.ok;
	throw organizationAttemptError(result.error);
}

function organizationAttemptError(detail: OrganizationAttemptError) {
	const message = detail.message.startsWith(`${detail.code}: `)
		? detail.message.slice(detail.code.length + 2)
		: detail.message;
	if (detail.name === "WorkAdmissionSpecificationError")
		return new WorkAdmissionSpecificationError(
			detail.missingResourceKeys ?? [],
		);
	if (detail.name === "WorkAdmissionError")
		return new WorkAdmissionError(
			detail.rejectionCode as WorkAdmissionRejectionCode,
			message,
		);
	if (detail.name === "WorkControlError")
		return new WorkControlError(
			detail.code as ConstructorParameters<typeof WorkControlError>[0],
			message,
		);
	return new WorkFactoryError(
		detail.code as ConstructorParameters<typeof WorkFactoryError>[0],
		message,
	);
}
