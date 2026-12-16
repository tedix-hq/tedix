import { isPlatformPrincipal } from "@tedix/auth/types";
import { getTediById } from "@tedix/db/queries/tedi-reads";
import { type BaseContext, createError, ErrorCodes } from "../orpc";

function isInternalServicePrincipal(context: BaseContext): boolean {
	return context.authType === "service-binding";
}

export function hasEmailProvisioningAuthority(context: BaseContext): boolean {
	return isInternalServicePrincipal(context) || isPlatformPrincipal(context);
}

export function requireEmailProvisioningAuthority(context: BaseContext): void {
	if (hasEmailProvisioningAuthority(context)) return;
	throw createError(
		ErrorCodes.FORBIDDEN,
		"Platform email provisioning authority required",
	);
}

/** Mailbox administration is for humans and operator keys; a tedi may only reserve. */
export function requireNonTediMailboxAdmin(context: BaseContext): void {
	if (context.authType === "tedi" && !hasEmailProvisioningAuthority(context)) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"A tedi cannot administer its own mailbox addresses",
		);
	}
}

export function assertOrganizationAccess(
	context: BaseContext,
	ownerOrganizationId: string,
): void {
	if (!context.organizationId) {
		if (hasEmailProvisioningAuthority(context)) {
			return;
		}
		throw createError(ErrorCodes.FORBIDDEN, "Organization context required");
	}
	if (
		context.organizationId !== ownerOrganizationId &&
		!hasEmailProvisioningAuthority(context)
	) {
		throw createError(ErrorCodes.FORBIDDEN, "Access denied to this mailbox");
	}
}

export async function requireTediEmailAccess(
	context: BaseContext,
	tediId: string,
) {
	if (
		context.authType === "tedi" &&
		context.tediId &&
		context.tediId !== tediId
	) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Tedi JWT cannot access another tedi mailbox",
		);
	}

	const tedi = await getTediById(context.db, tediId);
	if (!tedi) throw createError(ErrorCodes.NOT_FOUND, "Tedi not found");
	assertOrganizationAccess(context, tedi.organizationId);
	return tedi;
}

export function actorLabel(context: BaseContext): string {
	if (context.authType === "tedi" && context.tediId)
		return `tedi:${context.tediId}`;
	if (context.user?.sub) return `user:${context.user.sub}`;
	if (context.serviceAccount?.clientId)
		return `service:${context.serviceAccount.clientId}`;
	if (context.apiKey?.id) return `apikey:${context.apiKey.id}`;
	return context.authType ?? "unknown";
}
