import { getTediOrganizationId } from "@tedix/db/queries/tedi-reads";
import { type BaseContext, createError, ErrorCodes } from "../orpc";

export async function resolveOrganizationId(
	context: BaseContext,
): Promise<string> {
	if (context.organizationId) return context.organizationId;

	if (context.tediId) {
		const organizationId = await getTediOrganizationId(
			context.db,
			context.tediId,
		);
		if (organizationId) return organizationId;
	}

	throw createError(ErrorCodes.UNAUTHORIZED, "Organization required");
}

export function actorId(context: BaseContext): string | null {
	return (
		context.user?.sub ??
		context.descopeUserId ??
		context.apiKey?.id ??
		context.serviceAccount?.clientId ??
		context.tediId ??
		context.authType ??
		null
	);
}

export async function assertTediBelongsToOrg(
	context: BaseContext,
	tediId: string | undefined,
	organizationId: string,
): Promise<void> {
	if (!tediId) return;
	const tediOrgId = await getTediOrganizationId(context.db, tediId);
	if (tediOrgId !== organizationId) {
		throw createError(ErrorCodes.FORBIDDEN, "Tedi is not in this organization");
	}
}
