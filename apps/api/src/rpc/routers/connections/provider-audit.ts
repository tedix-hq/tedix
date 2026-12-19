import type { ConnectionProviderTemplate } from "@tedix/api-contract/schemas/connection-provider-templates";
import type {
	ProviderAuditDiscovery,
	ProviderAuditIssue,
	ProviderAuditSeverity,
} from "./provider-audit-types";
import {
	COMMON_IDENTITY_SCOPES,
	booleanOrNull,
	getUrlParam,
	inferOAuthRegistrationMode,
	inferOutboundConnectionType,
	logoKind,
	stringArray,
	stringOrNull,
	urlParamsArray,
	urlsEquivalent,
} from "./url-and-scopes";

type AuditOutboundAppInput = {
	app: Record<string, unknown>;
	referencedByOrg: boolean;
	providerTemplate?: ConnectionProviderTemplate;
	discovery?: ProviderAuditDiscovery | null;
	/** Today as YYYY-MM-DD (UTC); a DCR exception is overdue once reviewBy is before it. */
	today?: string;
};

export function auditOutboundAppRecord(input: AuditOutboundAppInput) {
	const { app, referencedByOrg, providerTemplate, discovery } = input;
	const today = input.today ?? new Date().toISOString().slice(0, 10);
	const appId = stringOrNull(app.id) ?? "unknown";
	const name = stringOrNull(app.name) ?? appId;
	const appType = stringOrNull(app.appType);
	const connectionType = inferOutboundConnectionType(app);
	const supportedScopes =
		providerTemplate?.supportedScopes ??
		(connectionType === "oauth"
			? (["tenant", "user"] as const)
			: (["tenant"] as const));
	const recommendedScope =
		providerTemplate?.recommendedScope ??
		(connectionType === "oauth" ? "user" : "tenant");
	const authorizationUrlParams = urlParamsArray(app.authorizationUrlParams);
	const tokenUrlParams = urlParamsArray(app.tokenUrlParams);
	const clientId = stringOrNull(app.clientId);
	const settings = {
		registrationMode: inferOAuthRegistrationMode(app),
		useDcr: booleanOrNull(app.useDcr),
		dcrUrl: stringOrNull(app.dcrUrl),
		hasClientId: !!clientId,
		authorizationUrl: stringOrNull(app.authorizationUrl),
		tokenUrl: stringOrNull(app.tokenUrl),
		revocationUrl: stringOrNull(app.revocationUrl),
		pkce: booleanOrNull(app.pkce),
		defaultScopes: stringArray(app.defaultScopes),
		resourceParameter: getUrlParam(authorizationUrlParams, "resource"),
		tokenResourceParameter: getUrlParam(tokenUrlParams, "resource"),
		registrationProvenance: providerTemplate?.registrationProvenance ?? null,
		dcrReviewBy: providerTemplate?.dcrException?.reviewBy ?? null,
	};
	const issues: ProviderAuditIssue[] = [];
	const addIssue = (
		severity: ProviderAuditSeverity,
		code: string,
		message: string,
		details?: Record<string, unknown>,
	) =>
		issues.push({
			severity,
			code,
			appId,
			message,
			details,
		});
	if (logoKind(app.logo) === "missing" || logoKind(app.logo) === "invalid") {
		addIssue(
			"warning",
			"logo_not_renderable",
			"Outbound app has no renderable logo.",
			{
				logoKind: logoKind(app.logo),
			},
		);
	}
	if (connectionType === "api_key") {
		if (appType && appType !== "apikey") {
			addIssue(
				"warning",
				"api_key_app_type_mismatch",
				"API-key provider is not tagged as appType=apikey in Descope.",
				{
					appType,
				},
			);
		}
		if (
			settings.authorizationUrl ||
			settings.tokenUrl ||
			settings.hasClientId ||
			settings.useDcr === true ||
			settings.dcrUrl
		) {
			addIssue(
				"critical",
				"api_key_has_oauth_fields",
				"API-key provider contains OAuth/DCR fields and may be misclassified.",
			);
		}
		if (!providerTemplate?.credentialProfile) {
			addIssue(
				"warning",
				"api_key_missing_credential_profile",
				"API-key provider has no Tedix credential profile for safe Token Vault input handling.",
			);
		}
	} else {
		if (appType && appType !== "oauth") {
			addIssue(
				"warning",
				"oauth_app_type_mismatch",
				"OAuth provider is not tagged as appType=oauth in Descope.",
				{
					appType,
				},
			);
		}
		if (!settings.useDcr && !settings.hasClientId) {
			addIssue(
				"critical",
				"oauth_missing_client",
				"OAuth provider has neither DCR enabled nor a stored client ID.",
			);
		}
		// MCP 2026-07-28 deprecates DCR: every dynamically registered client
		// needs a recorded exception, reviewed by its date.
		const dcrRegistered =
			settings.registrationMode === "dcr" ||
			settings.registrationProvenance === "dcr_managed" ||
			settings.registrationProvenance === "dcr_direct";
		if (dcrRegistered && !providerTemplate?.dcrException) {
			addIssue(
				"warning",
				"dcr_exception_missing",
				"This connection uses deprecated Dynamic Client Registration. If it is still needed for compatibility, record the reason and a review date.",
				{ registrationProvenance: settings.registrationProvenance },
			);
		} else if (
			dcrRegistered &&
			providerTemplate?.dcrException &&
			providerTemplate.dcrException.reviewBy < today
		) {
			addIssue(
				"warning",
				"dcr_exception_review_overdue",
				"The Dynamic Client Registration exception for this connection is past its review date.",
				{ reviewBy: providerTemplate.dcrException.reviewBy },
			);
		}
		if (settings.resourceParameter !== settings.tokenResourceParameter) {
			addIssue(
				"warning",
				"resource_parameter_mismatch",
				"Authorization and token resource parameters differ.",
				{
					authorizationResource: settings.resourceParameter,
					tokenResource: settings.tokenResourceParameter,
				},
			);
		}
		if (discovery?.error) {
			addIssue(
				"info",
				"oauth_metadata_discovery_failed",
				"Could not verify upstream MCP/OAuth metadata for this provider.",
				{
					error: discovery.error,
				},
			);
		} else if (discovery) {
			if (
				discovery.resource &&
				settings.resourceParameter &&
				!urlsEquivalent(settings.resourceParameter, discovery.resource)
			) {
				addIssue(
					"warning",
					"resource_parameter_drift",
					"Descope resource parameter differs from upstream protected-resource metadata.",
					{
						actual: settings.resourceParameter,
						expected: discovery.resource,
					},
				);
			}
			if (
				discovery.authorizationUrl &&
				settings.authorizationUrl &&
				!urlsEquivalent(settings.authorizationUrl, discovery.authorizationUrl)
			) {
				addIssue(
					"warning",
					"authorization_url_drift",
					"Descope authorization URL differs from upstream authorization-server metadata.",
					{
						actual: settings.authorizationUrl,
						expected: discovery.authorizationUrl,
					},
				);
			}
			if (
				discovery.tokenUrl &&
				settings.tokenUrl &&
				!urlsEquivalent(settings.tokenUrl, discovery.tokenUrl)
			) {
				addIssue(
					"warning",
					"token_url_drift",
					"Descope token URL differs from upstream authorization-server metadata.",
					{
						actual: settings.tokenUrl,
						expected: discovery.tokenUrl,
					},
				);
			}
			// MCP 2026-07-28 gives available pre-registered clients first priority.
			if (
				discovery.clientIdMetadataDocumentSupported &&
				dcrRegistered &&
				settings.registrationMode !== "cimd"
			) {
				addIssue(
					"warning",
					"cimd_available_legacy_client",
					"This connection uses deprecated Dynamic Client Registration. The authorization server supports client ID metadata documents. Review switching to one, since changing clients may require fresh consent.",
					{
						registrationMode: settings.registrationMode,
						registrationProvenance: settings.registrationProvenance,
					},
				);
			}
			if (!discovery.dcrUrl && settings.useDcr === true) {
				addIssue(
					"critical",
					"dcr_enabled_without_registration_endpoint",
					"Descope has DCR enabled but upstream metadata does not advertise a registration endpoint.",
				);
			}
			if (
				discovery.codeChallengeMethodsSupported.includes("S256") &&
				settings.pkce !== true
			) {
				addIssue(
					"warning",
					"pkce_disabled",
					"Upstream authorization server supports S256 PKCE, but Descope has PKCE disabled.",
				);
			}
			if (
				discovery.scopesSupported.length === 0 &&
				settings.defaultScopes.length === 0
			) {
				addIssue(
					"info",
					"no_scopes_advertised",
					"Upstream protected resource does not advertise scopes and Descope has no default scopes.",
				);
			}
			if (discovery.scopesSupported.length > 0) {
				const advertised = new Set(discovery.scopesSupported);
				const unadvertised = settings.defaultScopes.filter(
					(scope) =>
						!advertised.has(scope) && !COMMON_IDENTITY_SCOPES.has(scope),
				);
				if (unadvertised.length > 0) {
					addIssue(
						"info",
						"scopes_not_advertised_by_resource",
						"Descope default scopes include scopes not advertised by the MCP protected resource.",
						{
							scopes: unadvertised,
						},
					);
				}
			}
		}
	}
	return {
		appId,
		name,
		appType,
		connectionType,
		referencedByOrg,
		logoKind: logoKind(app.logo),
		tokenScope: recommendedScope,
		supportedScopes,
		recommendedScope,
		settings,
		discovery: discovery ?? null,
		issues,
	};
}
