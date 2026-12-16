import { baseErrorConstructors } from "@tedix/api-contract/errors";

export type BillingReturnState =
	| "success"
	| "cancelled"
	| "topup-success"
	| "topup-cancelled";

/**
 * Canonical destination for organization billing flows: Tedix OS
 * `/admin/billing`. OS tenancy is hostname-based (`{slug}.os.tedix.dev`
 * resolves the organization), so there is no slug path segment. The OS client
 * normally passes its own tenant-origin successUrl/cancelUrl/returnUrl; this
 * default covers callers that do not pass one.
 *
 * The `state` param drives the OS return handshake
 * (`?checkout=success|cancelled|topup-success|topup-cancelled` — invalidate the billing reads, show a
 * notice). Both URLs feed the Stripe checkout idempotency key
 * (`stripeCheckoutIdempotencyKey`), so changing this shape rotates those keys.
 */
export function buildBillingSettingsUrl(input: {
	osUrl: string;
	state?: BillingReturnState;
}): string {
	const url = new URL("/admin/billing", input.osUrl);
	if (input.state) url.searchParams.set("checkout", input.state);
	return url.toString();
}

/**
 * Refuse a caller-supplied Stripe return URL outside Tedix OS, so a payment
 * session cannot send the payer to another site. The OS origin itself and its
 * tenant origins (`{slug}.{os-host}`, same scheme and port) are accepted.
 */
export function requireOsReturnUrl(
	value: string | undefined,
	osUrl: string,
	field: string,
): string | undefined {
	if (value === undefined) return undefined;
	const os = new URL(osUrl);
	const url = new URL(value);
	const host = url.hostname;
	const sameHost =
		host === os.hostname ||
		(host.endsWith(`.${os.hostname}`) &&
			!host.slice(0, -os.hostname.length - 1).includes("."));
	if (
		url.protocol !== os.protocol ||
		url.port !== os.port ||
		!sameHost ||
		url.username ||
		url.password
	) {
		throw baseErrorConstructors.BAD_REQUEST({
			message: `${field} must be a Tedix OS URL`,
		});
	}
	return value;
}
