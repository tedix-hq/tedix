export type ProviderAuditSeverity = "critical" | "warning" | "info";

export type ProviderAuditIssue = {
	severity: ProviderAuditSeverity;
	code: string;
	appId: string;
	message: string;
	details?: Record<string, unknown>;
};

export type ProviderAuditDiscovery = {
	protectedResourceMetadataUrl: string | null;
	authorizationServerMetadataUrl: string | null;
	resource: string | null;
	authorizationServer: string | null;
	authorizationUrl: string | null;
	tokenUrl: string | null;
	revocationUrl: string | null;
	dcrUrl: string | null;
	clientIdMetadataDocumentSupported: boolean;
	scopesSupported: string[];
	authorizationServerScopesSupported: string[];
	codeChallengeMethodsSupported: string[];
	tokenEndpointAuthMethodsSupported: string[];
	error: string | null;
};
