import { baseErrorConstructors } from "@tedix/api-contract/errors";

export type BillingReturnState =
	| "success"
	| "cancelled"
	| "topup-success"
	| "topup-cancelled";

/**
 * Default destination for billing flows: `/admin/billing` on the OS host of the
 * organization that started them.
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
 * Require caller-supplied Stripe return URLs to use the configured OS origin.
 */
export function requireOsReturnUrl(
	value: string | undefined,
	osUrl: string,
	field: string,
): string | undefined {
	if (value === undefined) return undefined;
	const os = new URL(osUrl);
	const url = new URL(value);
	if (
		url.protocol !== os.protocol ||
		url.origin !== os.origin ||
		url.username ||
		url.password
	) {
		throw baseErrorConstructors.BAD_REQUEST({
			message: `${field} must be a Tedix OS URL`,
		});
	}
	return value;
}
