import type {
	ConnectionCapability,
	ConnectionProvider,
} from "../schemas/connections";
import type { ConnectionInventoryRow } from "../schemas/connection-inventory";
import {
	isGoogleDataScope,
	isIdentityScope,
	missingConnectionScopes,
} from "@tedix/api-contract/utils/connection-scopes";

export function buildConnectionSetupUrl(input: {
	providerId: string;
	scope?: "tenant" | "user";
	scopes?: readonly string[];
	connectionInstanceId?: string;
	capabilityId?: string;
}): string {
	const params = new URLSearchParams({ connect: input.providerId });
	if (input.scopes?.length) params.set("scopes", input.scopes.join(","));
	if (input.connectionInstanceId)
		params.set("connectionInstanceId", input.connectionInstanceId);
	if (input.capabilityId) params.set("capability", input.capabilityId);
	return `${input.scope === "user" ? "/account" : "/admin"}/connections?${params}`;
}

/** Show the exact account without opening connection setup. */
export function buildConnectionCheckUrl(
	providerId: string,
	scope: ConnectionInventoryRow["scope"],
	connectionInstanceId?: string | null,
) {
	const params = new URLSearchParams({ check: providerId });
	if (connectionInstanceId)
		params.set("connectionInstanceId", connectionInstanceId);
	return `${scope === "user" ? "/account" : "/admin"}/connections?${params}`;
}

/** Reply text for an inconclusive check, linking to the account without opening setup. */
export function connectionCheckGuidance(
	row: Pick<
		ConnectionInventoryRow,
		"scope" | "connectionInstanceId" | "accountState"
	> & { provider: Pick<ConnectionProvider, "appId"> },
) {
	if (row.accountState !== "restricted" && row.accountState !== "unknown")
		return { statusNote: null, checkUrl: null };
	const checkUrl = buildConnectionCheckUrl(
		row.provider.appId,
		row.scope,
		row.connectionInstanceId,
	);
	const reason =
		row.accountState === "restricted"
			? "The provider refused the status check."
			: "Status unavailable.";
	return {
		checkUrl,
		statusNote: `${reason} [Check now](${checkUrl}) in Connections. This does not mean the account is missing.`,
	};
}

/**
 * What a checked account was not allowed to do. An account that kept back the
 * person's name or picture still does everything.
 */
export function missingCapabilities(
	capabilities: readonly ConnectionCapability[] = [],
): ConnectionCapability[] {
	return capabilities.filter(
		(capability) =>
			capability.verified &&
			((capability.state === "not_configured" &&
				!(
					capability.requiredScopes.length &&
					capability.requiredScopes.every(isIdentityScope)
				)) ||
				capability.state === "needs_reauth"),
	);
}

/** What a provider's permissions depend on. */
export type PermissionProvider = Pick<
	ConnectionProvider,
	| "appId"
	| "name"
	| "enabled"
	| "availableScopes"
	| "supportedScopes"
	| "credentialProfile"
>;

/** Projects configured scope groups, never provider-name heuristics or execution authority. */
export function projectConnectionCapabilities(
	row: Pick<
		ConnectionInventoryRow,
		"scope" | "accountState" | "connection" | "connectionInstanceId"
	> & { provider: PermissionProvider },
): ConnectionCapability[] {
	const { provider, connection, accountState, scope } = row;
	const groups = provider.credentialProfile?.scopeGroups;
	const defaults = provider.credentialProfile?.defaultScopes;
	const definitions = groups?.length
		? groups
		: [
				{
					id: "access",
					label: "Access",
					// Sign-in asks for everything a provider without declared
					// permissions offers, and Google lets people leave some out.
					scopes: defaults?.length
						? defaults
						: provider.availableScopes.filter(isGoogleDataScope),
				},
			];
	return definitions.map((group) => {
		const verified =
			accountState !== "unknown" && accountState !== "restricted";
		const supported =
			provider.enabled && provider.supportedScopes.includes(scope);
		const state: ConnectionCapability["state"] = !supported
			? "not_supported"
			: accountState === "expired" ||
				  connection?.status === "reconnect_needed" ||
				  connection?.status === "revoked"
				? "needs_reauth"
				: accountState === "present" && connection?.status === "connected"
					? missingConnectionScopes(group.scopes, connection.scopes).length
						? "not_configured"
						: "connected"
					: "not_configured";
		return {
			id: group.id,
			label: group.label,
			...("description" in group ? { description: group.description } : {}),
			requiredScopes: [...group.scopes],
			state,
			verified,
			setupUrl: buildConnectionSetupUrl({
				providerId: provider.appId,
				scope,
				scopes: group.scopes,
				connectionInstanceId: row.connectionInstanceId,
				capabilityId: group.id,
			}),
		};
	});
}
