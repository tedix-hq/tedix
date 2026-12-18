import type {
	DescopeAihDriftIssue,
	DescopeAihDriftReport,
} from "@tedix/api-contract/schemas/descope-aih";
import { buildConnectionProviderMaps } from "@tedix/db/queries/connection-providers";
import {
	normalizeStrings,
	type DescopeAihDriftSnapshot,
	type DescopeOutboundApp,
} from "./descope-aih-drift-snapshot";

const EXPECTED_OUTBOUND_APP_TYPE = {
	oauth: "oauth",
	api_key: "apikey",
} as const;

export function checkConnectionProviderDrift(
	snapshot: DescopeAihDriftSnapshot,
	report: DescopeAihDriftReport,
	addIssue: (issue: DescopeAihDriftIssue) => void,
): void {
	const outboundAppIds = new Set(
		snapshot.outboundApps.map((app) => app.id).filter(Boolean) as string[],
	);
	const outboundAppsById = new Map(
		snapshot.outboundApps
			.filter((app): app is DescopeOutboundApp & { id: string } => !!app.id)
			.map((app) => [app.id, app]),
	);
	const { byDescopeAppId: providerByDescopeId } = buildConnectionProviderMaps(
		snapshot.providers,
	);

	const appsByProvider = new Map<string, Set<string>>();
	for (const app of snapshot.d1Apps) {
		if (!app.connectionProviderId) continue;
		if (!appsByProvider.has(app.connectionProviderId)) {
			appsByProvider.set(app.connectionProviderId, new Set());
		}
		appsByProvider.get(app.connectionProviderId)!.add(app.slug);
	}

	for (const providerId of providerByDescopeId.keys()) {
		if (!appsByProvider.has(providerId))
			appsByProvider.set(providerId, new Set());
	}

	for (const providerId of appsByProvider.keys()) {
		const appSlugs = [...(appsByProvider.get(providerId) ?? [])].sort();
		const hasDescopeOutboundApp = outboundAppIds.has(providerId);
		const outboundApp = outboundAppsById.get(providerId);
		const provider = providerByDescopeId.get(providerId);
		const expectedType = provider?.type ?? null;
		const expectedDescopeType = expectedType
			? EXPECTED_OUTBOUND_APP_TYPE[expectedType]
			: null;
		const expectedDefaultScopes = normalizeStrings(
			provider?.credentialProfile?.defaultScopes ?? provider?.requiredScopes,
		);
		const actualDefaultScopes = normalizeStrings(outboundApp?.defaultScopes);
		const actualDefaultScopeSet = new Set(actualDefaultScopes);
		const missingDefaultScopes = expectedDefaultScopes.filter(
			(scope) => !actualDefaultScopeSet.has(scope),
		);
		const extraDefaultScopes = actualDefaultScopes.filter(
			(scope) => !expectedDefaultScopes.includes(scope),
		);
		const expectedUseDcr =
			provider?.type === "oauth" ? provider.oauthConfig?.useDcr === true : null;
		const expectedLogo = provider?.icon ?? null;
		const backing = hasDescopeOutboundApp ? "descope" : "missing";
		report.connectionProviders.push({
			providerId,
			appSlugs,
			backing,
			expectedType,
			actualType: outboundApp?.appType ?? null,
			expectedUseDcr,
			actualUseDcr: outboundApp?.useDcr ?? null,
			expectedLogo,
			hasLogo: outboundApp ? Boolean(outboundApp.logo) : null,
		});

		if (!hasDescopeOutboundApp && appSlugs.length > 0) {
			addIssue({
				severity: "critical",
				code: "connection_provider_missing",
				resourceType: "connection_provider",
				resourceId: providerId,
				resourceName: providerId,
				message: `D1 app metadata references provider ${providerId}, but Descope has no matching outbound app.`,
				details: { appSlugs },
			});
		}
		// The registry is a product catalogue, not the credential authority:
		// resolveCredentialChain reads Descope's Token Vault, so an unregistered
		// provider still serves tokens. It is invisible on the Connections
		// surface though, and nothing can fail closed on the registry while these
		// exist.
		if (!provider && appSlugs.length > 0 && hasDescopeOutboundApp) {
			addIssue({
				severity: "warning",
				code: "connection_provider_unregistered",
				resourceType: "connection_provider",
				resourceId: providerId,
				resourceName: providerId,
				message: `Provider ${providerId} is live in Descope and referenced by D1 apps, but has no connection_providers row — it cannot be managed from the Connections surface.`,
				details: { appSlugs },
			});
		}
		if (!hasDescopeOutboundApp && provider) {
			addIssue({
				severity: "warning",
				code: "connection_provider_registry_missing",
				resourceType: "connection_provider",
				resourceId: providerId,
				resourceName: provider.name,
				message: `Tedix connection provider ${providerId} is registered in code but has no matching Descope outbound app.`,
				details: { providerType: provider.type },
			});
		}
		if (
			outboundApp &&
			expectedDescopeType &&
			outboundApp.appType &&
			outboundApp.appType !== expectedDescopeType
		) {
			addIssue({
				severity: "warning",
				code: "connection_provider_type_drift",
				resourceType: "connection_provider",
				resourceId: providerId,
				resourceName: provider?.name ?? providerId,
				message: `Descope outbound app ${providerId} is ${outboundApp.appType}; expected ${expectedDescopeType}.`,
				details: { expected: expectedDescopeType, actual: outboundApp.appType },
			});
		}
		if (outboundApp && expectedUseDcr === true && outboundApp.useDcr !== true) {
			addIssue({
				severity: "warning",
				code: "connection_provider_dcr_drift",
				resourceType: "connection_provider",
				resourceId: providerId,
				resourceName: provider?.name ?? providerId,
				message: `Descope outbound app ${providerId} is not using DCR, but the Tedix provider registry expects DCR.`,
				details: {
					expectedUseDcr,
					actualUseDcr: outboundApp.useDcr ?? null,
					expectedDcrUrl: provider?.oauthConfig?.dcrUrl ?? null,
					actualDcrUrl: outboundApp.dcrUrl ?? null,
				},
			});
		}
		if (outboundApp && expectedLogo && !outboundApp.logo) {
			addIssue({
				severity: "warning",
				code: "connection_provider_logo_missing",
				resourceType: "connection_provider",
				resourceId: providerId,
				resourceName: provider?.name ?? providerId,
				message: `Descope outbound app ${providerId} is missing a logo while Tedix has a provider logo configured.`,
				details: { expectedLogo },
			});
		}
		if (
			outboundApp &&
			expectedType === "oauth" &&
			expectedDefaultScopes.length > 0 &&
			actualDefaultScopes.length === 0
		) {
			addIssue({
				severity: "critical",
				code: "connection_provider_default_scopes_missing",
				resourceType: "connection_provider",
				resourceId: providerId,
				resourceName: provider?.name ?? providerId,
				message: `Descope outbound app ${providerId} has no default scopes, but Tedix provider metadata requires explicit OAuth scopes.`,
				details: { expectedDefaultScopes, actualDefaultScopes },
			});
		}
		if (
			outboundApp &&
			expectedType === "oauth" &&
			expectedDefaultScopes.length > 0 &&
			actualDefaultScopes.length > 0 &&
			(missingDefaultScopes.length > 0 || extraDefaultScopes.length > 0)
		) {
			addIssue({
				severity: "warning",
				code: "connection_provider_default_scopes_drift",
				resourceType: "connection_provider",
				resourceId: providerId,
				resourceName: provider?.name ?? providerId,
				message: `Descope outbound app ${providerId} default scopes differ from Tedix provider metadata.`,
				details: {
					expectedDefaultScopes,
					actualDefaultScopes,
					missingDefaultScopes,
					extraDefaultScopes,
				},
			});
		}
	}
	report.connectionProviders.sort((a, b) =>
		a.providerId.localeCompare(b.providerId),
	);
}
