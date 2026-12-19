import {
	descopeProjectUserIdentity,
	descopeTenantIdentity,
} from "@tedix/auth/external-identity";
import type { JWTPayload } from "@tedix/auth/types";
import {
	getOrganizationByDescopeId,
	getOrganizationByExternalIdentity,
} from "@tedix/db/queries/organizations/records";
import { resolvePrincipalIdentity } from "@tedix/db/queries/principal-identities";
import type { BaseContext } from "./context";

export async function resolveOrganizationForIdentityToken(
	context: BaseContext,
	payload: { iss: string },
	tenantId: string,
) {
	return (
		(await getOrganizationByExternalIdentity(
			context.db,
			descopeTenantIdentity(payload, tenantId),
		)) ?? (await getOrganizationByDescopeId(context.db, tenantId))
	);
}

export function descopeUserIdentityForContext(
	context: BaseContext,
	payload: JWTPayload,
) {
	return descopeProjectUserIdentity(payload, {
		projectId: context.env.DESCOPE_PROJECT_ID,
		baseUrl: context.env.DESCOPE_BASE_URL,
	});
}

export async function resolveCanonicalUserId(
	context: BaseContext,
	payload: JWTPayload,
): Promise<string | undefined> {
	if (!payload.sub) return undefined;
	const mapping = await resolvePrincipalIdentity(
		context.db,
		descopeUserIdentityForContext(context, payload),
		{ principalType: "user" },
	);
	return mapping?.principalId;
}
