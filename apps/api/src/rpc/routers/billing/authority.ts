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
 * Platform billing authority mints spending power: it grants top-up credits,
 * sets an organization's included credits, corrects a billing period and
 * records provider reconciliation. `isPlatformPrincipal` answers true for a
 * TEDI token carrying `platform:admin` in `tediScopes`, which made a second
 * door into the one thing VISION.md says stays owner-held.
 *
 * A tedi is therefore never platform billing authority, whatever its scopes
 * say. Human, operator API key, M2M and service-binding principals are
 * unchanged; these authority procedures have no tedi-runtime caller.
 */
export function requirePlatformBillingAuthority(context: BaseContext): string {
	if (context.authType === "tedi") {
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
		context.tediId ??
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
	if (context.authType === "tedi") {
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
