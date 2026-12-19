import { getOrganizationById } from "@tedix/db/queries/organizations/records";
import { type BaseContext, createError, ErrorCodes } from "../orpc";

export async function requireOrganizationAccess(
	context: BaseContext,
	organizationId: string,
) {
	const org = await getOrganizationById(context.db, organizationId);
	if (!org) {
		throw createError(ErrorCodes.NOT_FOUND, "Organization not found");
	}

	if (!context.organizationId || context.organizationId !== organizationId) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Organization access denied for this resource",
		);
	}

	return org;
}
