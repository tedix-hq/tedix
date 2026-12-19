import { isPlatformPrincipal } from "@tedix/auth/types";
import { createError, ErrorCodes } from "../orpc";

/**
 * A `service-binding` adapter calls the Tedix gateway as a trusted internal
 * caller acting for `auth.organizationId`. Only a platform operator may name
 * an organization other than the app's own.
 */
export function assertAdapterGatewayOrganization(
	context: Parameters<typeof isPlatformPrincipal>[0],
	organizationId: string,
	config: unknown,
): void {
	const auth = (
		config as { auth?: { type?: unknown; organizationId?: unknown } }
	)?.auth;
	if (
		auth?.type === "service-binding" &&
		auth.organizationId !== organizationId &&
		!isPlatformPrincipal(context)
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"An adapter can call the gateway only for its own organization",
		);
}
