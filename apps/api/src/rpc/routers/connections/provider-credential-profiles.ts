import type { ConnectionCredentialProfile } from "@tedix/api-contract/schemas/connection-provider-templates";
import {
	ConnectionCredentialProfileSchema,
	type ConnectionToolCapability,
} from "@tedix/api-contract/schemas/connections";
import type { CredentialScope } from "./connection-candidates";
import type { AppPin } from "./inventory-accounts";
import { normalizeRequestedScopes } from "./url-and-scopes";

export type ReferencedProviders = {
	references: Map<
		string,
		Array<{
			appId: string;
			appSlug: string;
			appName: string;
			source: "app" | "tool" | "aggregate";
		}>
	>;
	complete: boolean;
	/** The provider and account each of the organization's own apps is set to. */
	appPins: Map<string, AppPin>;
	personalAccountReferences: Map<string, Set<string | null>>;
	/** Per provider, the apps that work only on a personal account, with their pins. */
	personalOnlyApps: Map<string, Map<string, Set<string | null>>>;
	/** Per provider and app, the accounts the app uses. */
	accountScopes: Map<string, Map<string, Set<CredentialScope>>>;
	ids: Set<string>;
	credentialProfiles: Map<string, ConnectionCredentialProfile>;
	connectionScopes: Map<string, string[]>;
	toolCapabilities: Map<string, ConnectionToolCapability[]>;
	toolCapabilitiesComplete: Map<string, boolean>;
};

function readCredentialProfile(
	value: unknown,
): ConnectionCredentialProfile | null {
	const parsed = ConnectionCredentialProfileSchema.safeParse(value);
	return parsed.success ? parsed.data : null;
}

export function rememberReferencedProvider(
	referenced: ReferencedProviders,
	providerId: unknown,
	profileValue?: unknown,
	scopesValue?: unknown,
): void {
	if (typeof providerId !== "string" || providerId.length === 0) return;
	referenced.ids.add(providerId);
	if (!referenced.credentialProfiles.has(providerId)) {
		const profile = readCredentialProfile(profileValue);
		if (profile) referenced.credentialProfiles.set(providerId, profile);
	}
	const scopes = Array.isArray(scopesValue)
		? normalizeRequestedScopes(
				scopesValue.filter(
					(scope): scope is string => typeof scope === "string",
				),
			)
		: undefined;
	if (scopes) {
		referenced.connectionScopes.set(providerId, [
			...new Set([
				...(referenced.connectionScopes.get(providerId) ?? []),
				...scopes,
			]),
		]);
	}
}
