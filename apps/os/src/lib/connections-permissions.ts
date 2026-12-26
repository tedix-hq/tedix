import type { ConnectionProvider } from "@tedix/api-contract/schemas/connections";
import { useOsOperationalContext } from "@/lib/use-os-preferences";

/**
 * Whether the caller may actually connect or disconnect.
 *
 * Shared credentials and API keys are organization resources, so they require
 * `integrations:manage`. A user-scoped OAuth credential belongs only to the
 * signed-in person; the API permits it with `apps:read` plus that human's
 * subject-bound session.
 */
export function useCanManageConnections(): boolean {
	const context = useOsOperationalContext();
	return (
		context.data?.authority.permissions.includes("integrations:manage") ?? false
	);
}

/**
 * Whether the caller may run the sign-in settings check. It reads every
 * provider app on the platform, so the API refuses organization admins.
 */
export function useCanAuditProviderSettings(): boolean {
	const context = useOsOperationalContext();
	return (
		context.data?.authority.permissions.includes("platform:admin") ?? false
	);
}

/** Whether the signed-in human may connect or remove their own OAuth grant. */
export function useCanManagePersonalOauthConnections(): boolean {
	const context = useOsOperationalContext();
	return context.data?.authority.permissions.includes("apps:read") ?? false;
}

export function useCanBindPersonalAccounts(): boolean {
	const context = useOsOperationalContext();
	return context.data?.authority.permissions.includes("apps:update") ?? false;
}

export const CONNECTIONS_MANAGE_DENIED_REASON =
	"Organization connections and API keys require the Manage integrations permission.";

export const PERSONAL_OAUTH_MANAGE_DENIED_REASON =
	"Managing your personal OAuth connection requires workspace access.";

/**
 * The credential scope an OAuth connect should request when the caller did not
 * pick one: the provider's recommendation when supported, else the widest
 * supported scope, defaulting to tenant.
 */
export function effectiveConnectionScope(
	provider: ConnectionProvider | undefined,
	tokenScope?: "tenant" | "user",
): "tenant" | "user" {
	return (
		tokenScope ??
		(provider?.supportedScopes?.includes(provider.recommendedScope)
			? provider.recommendedScope
			: provider?.supportedScopes?.includes("user")
				? "user"
				: "tenant")
	);
}
