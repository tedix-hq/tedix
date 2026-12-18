import type { ConnectionProviderTemplate } from "@tedix/api-contract/schemas/connection-provider-templates";
import type { McpServerRecord } from "@tedix/api-contract/schemas/descope-aih";

type JsonRecord = Record<string, unknown>;

type DescopeServer = {
	id: string;
	name: string;
	audienceWhitelist?: string[] | null;
	tags?: string[] | null;
	loginPageURL?: string | null;
	loginPageUrl?: string | null;
	skipConsentScreen?: boolean | null;
	dynamicRegistration?: {
		flowId?: string | null;
		disableApprovedScopesAsDefault?: boolean | null;
	} | null;
	approvedScopes?: Record<string, unknown> | null;
	sessionSettings?: McpServerRecord["sessionSettings"];
};

export type DescopeClient = {
	id?: string;
	name?: string | null;
	clientId?: string | null;
	client_id?: string | null;
	mcpServerId?: string | null;
	status?: string | null;
	scopes?: string[] | null;
	tags?: string[] | null;
};

export type DescopeOutboundApp = {
	id?: string;
	name?: string | null;
	appType?: string | null;
	clientId?: string | null;
	clientSecret?: string | null;
	logo?: string | null;
	useDcr?: boolean | null;
	dcrUrl?: string | null;
	authorizationUrl?: string | null;
	tokenUrl?: string | null;
	defaultScopes?: string[] | null;
};

type DescopeTenant = { id?: string; name?: string | null };

type DescopeRole = {
	name?: string;
	permissionNames?: string[] | null;
	permissionsNames?: string[] | null;
};

export type DescopeFgaRelation = {
	target?: string;
	relationDefinition: string;
	namespace: string;
	resource: string;
};

export type DescopeAihDriftSnapshot = {
	checkedAt: string;
	projectId: string;
	servers: DescopeServer[];
	clientsByServerId: Map<string, DescopeClient[]>;
	outboundApps: DescopeOutboundApp[];
	tenants: DescopeTenant[];
	roles: DescopeRole[];
	fgaRelations: DescopeFgaRelation[];
	fgaQueryError?: string | null;
	providers: ConnectionProviderTemplate[];
	d1Apps: Array<{
		id: string;
		slug: string;
		name: string;
		descopeResourceId: string | null;
		authMode: string | null;
		codeMode: boolean | null;
		connectionProviderId: string | null;
		metadata?: unknown;
	}>;
	d1Tedis: Array<{
		id: string;
		slug: string;
		name: string;
		descopeMcpResourceId: string | null;
		descopeUserId: string | null;
		mcpCapabilityProfile?: string | null;
	}>;
};

export function asRecord(value: unknown): JsonRecord {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as JsonRecord)
		: {};
}

export function stringOrNull(value: unknown): string | null {
	return typeof value === "string" && value.trim() ? value : null;
}

export function extractApprovedScopeNames(
	approvedScopes: Record<string, unknown> | null | undefined,
): string[] {
	const names = new Set<string>();
	for (const value of Object.values(approvedScopes ?? {})) {
		if (!Array.isArray(value)) continue;
		for (const entry of value) {
			if (typeof entry === "string") {
				names.add(entry);
				continue;
			}
			const name = stringOrNull(asRecord(entry).name);
			if (name) names.add(name);
		}
	}
	return [...names].sort();
}

export function normalizeClient(client: DescopeClient) {
	return {
		id: client.id ?? "",
		name: client.name ?? null,
		clientId: client.clientId ?? client.client_id ?? null,
		mcpServerId: client.mcpServerId ?? null,
		status: client.status ?? null,
		scopes: [...(client.scopes ?? [])].sort(),
		tags: [...(client.tags ?? [])].sort(),
	};
}

export function loginFlow(server: DescopeServer): string | null {
	const url = server.loginPageURL ?? server.loginPageUrl;
	if (!url) return null;
	try {
		return new URL(url).searchParams.get("flow");
	} catch {
		return null;
	}
}

export function cimdDomainPolicies(server: DescopeServer): string[] {
	const settings = asRecord(asRecord(server).cimdSettings);
	const domainPolicies = asRecord(settings.domainPolicies);
	const policies = Array.isArray(domainPolicies.policies)
		? domainPolicies.policies
		: [];
	return policies
		.map((policy) => stringOrNull(asRecord(policy).domainPattern))
		.filter((pattern): pattern is string => Boolean(pattern))
		.sort();
}

export function cimdEnabled(server: DescopeServer): boolean {
	const settings = asRecord(asRecord(server).cimdSettings);
	return settings.enabled === true;
}

export function sessionSettingsEnabled(server: DescopeServer): boolean {
	const settings = asRecord(asRecord(server).sessionSettings);
	return settings.enabled === true;
}

/**
 * Preserve provider field names and units so console changes can be compared
 * without interpreting disabled resource settings as effective lifetimes.
 */
export function sessionLifetimes(
	server: Pick<DescopeServer, "sessionSettings">,
): Record<string, string | number> {
	return Object.fromEntries(
		Object.entries(asRecord(asRecord(server).sessionSettings))
			.filter(
				(entry): entry is [string, string | number] =>
					entry[0] !== "enabled" &&
					(typeof entry[1] === "number" || typeof entry[1] === "string"),
			)
			.sort(([a], [b]) => a.localeCompare(b)),
	);
}

export function normalizeStrings(
	values: string[] | null | undefined,
): string[] {
	return [
		...new Set((values ?? []).map((value) => value.trim()).filter(Boolean)),
	].sort();
}

export function normalizeMcpConfig(metadata: unknown): JsonRecord {
	return asRecord(asRecord(metadata).mcpConfig);
}
