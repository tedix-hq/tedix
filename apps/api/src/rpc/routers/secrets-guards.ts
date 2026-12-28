/** Checks shared by the app, organization and tedi secrets routers. */

import { type BaseContext, createError, ErrorCodes } from "../orpc";

export function requireAdminOrOwner(context: BaseContext): void {
	const role = context.userRole;
	if (!role || !["admin", "owner"].includes(role)) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Only admins and owners can manage secrets",
		);
	}
}

export function getMasterKey(env: CloudflareEnv): string {
	const masterKey = (env as { SECRETS_MASTER_KEY?: string }).SECRETS_MASTER_KEY;
	if (!masterKey) {
		throw createError(
			ErrorCodes.INTERNAL_SERVER_ERROR,
			"Secrets encryption not configured. SECRETS_MASTER_KEY is missing.",
		);
	}
	return masterKey;
}
