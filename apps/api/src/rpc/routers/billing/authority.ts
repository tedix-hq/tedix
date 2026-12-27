import { baseErrorConstructors } from "@tedix/api-contract/errors";
import { isPlatformPrincipal } from "@tedix/auth/types";
import { resolveBillingSettlementMode } from "../../../lib/billing-settlement-mode";
import { type BaseContext } from "../../orpc";

export function requireManagedSettlement(context: BaseContext): void {
	if (resolveBillingSettlementMode(context.env) !== "managed") {
		throw baseErrorConstructors.FORBIDDEN({
			message: "Managed billing settlement is not enabled",
		});
	}
}

/**
 * A tedi's own token arrives as `tedi`. Through the MCP gateway the same tedi
 * arrives as `service-binding`, and only its id says who is calling.
 */
function isTedi(context: BaseContext): boolean {
	return context.authType === "tedi" || Boolean(context.tediId);
}

/**
 * Platform billing authority mints spending power: it grants top-up credits,
 * sets an organization's included credits, corrects a billing period and
 * records provider reconciliation. `isPlatformPrincipal` answers true for a
 * TEDI token carrying `platform:admin` in `tediScopes`, which made a second
 * door into the one thing VISION.md says stays owner-held.
 *
 * A tedi is therefore never platform billing authority, whatever its scopes
 * say and however it calls. Human, operator API key, M2M and service-binding
 * principals without a tedi id are unchanged.
 */
export function requirePlatformBillingAuthority(context: BaseContext): string {
	if (isTedi(context)) {
		throw baseErrorConstructors.FORBIDDEN({
			message:
				"Platform billing authority is never held by a tedi principal; credits stay owner-held",
		});
	}
	if (!isPlatformPrincipal(context)) {
		throw baseErrorConstructors.FORBIDDEN({
			message: "Platform billing authority is required",
		});
	}
	return (
		context.user?.sub ??
		context.apiKey?.id ??
		context.serviceAccount?.clientId ??
		"platform-admin"
	);
}

/**
 * Caps, top-ups and pay-as-you-go are the owner's limits on spending, so a
 * tedi never holds this authority either, even with `platform:admin`.
 */
export function requireOrganizationBillingAuthority(
	context: BaseContext,
): string {
	if (isTedi(context)) {
		throw baseErrorConstructors.FORBIDDEN({
			message:
				"Organization billing authority is never held by a tedi principal",
		});
	}
	if (
		!isPlatformPrincipal(context) &&
		context.userRole !== "owner" &&
		context.userRole !== "admin"
	) {
		throw baseErrorConstructors.FORBIDDEN({
			message: "Organization owner or admin authority is required",
		});
	}
	return (
		context.user?.sub ??
		context.apiKey?.id ??
		context.serviceAccount?.clientId ??
		"organization-admin"
	);
}
