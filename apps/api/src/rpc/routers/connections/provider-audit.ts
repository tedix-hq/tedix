import type { ConnectionProviderTemplate } from "@tedix/api-contract/schemas/connection-provider-templates";
import {
	collectOutboundAppAuditIssues,
	readOutboundAppAuditSettings,
} from "./provider-audit-helpers";
import type { ProviderAuditDiscovery } from "./provider-audit-types";
import {
	inferOutboundConnectionType,
	logoKind,
	stringOrNull,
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
	const appLogoKind = logoKind(app.logo);
	const supportedScopes =
		providerTemplate?.supportedScopes ??
		(connectionType === "oauth"
			? (["tenant", "user"] as const)
			: (["tenant"] as const));
	const recommendedScope =
		providerTemplate?.recommendedScope ??
		(connectionType === "oauth" ? "user" : "tenant");
	const settings = readOutboundAppAuditSettings(app, providerTemplate);
	const issues = collectOutboundAppAuditIssues({
		appId,
		appType,
		connectionType,
		logoKind: appLogoKind,
		settings,
		providerTemplate,
		discovery,
		today,
	});
	return {
		appId,
		name,
		appType,
		connectionType,
		referencedByOrg,
		logoKind: appLogoKind,
		tokenScope: recommendedScope,
		supportedScopes,
		recommendedScope,
		settings,
		discovery: discovery ?? null,
		issues,
	};
}
