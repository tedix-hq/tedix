import { buildPlatformOrigin } from "@tedix/tenant-directory";
import type { AihEnv } from "./aih-config.ts";
import {
	createDescopeResource,
	deleteDescopeResource,
	loadAllDescopeResources,
	loadDescopeResource,
	updateDescopeResource,
	type DescopeResource,
} from "./descope-resource.ts";

const OS_ORIGIN = buildPlatformOrigin("os");
export const MCP_CONSENT_PAGE_URL = `${OS_ORIGIN}/oauth/consent`;

export interface McpServerCreateParams {
	/** Display name shown in Descope Console and consent screens */
	name: string;
	/** Optional description */
	description?: string;
	/** Complete exact audience set accepted by the shared MCP resource server. */
	audienceWhitelist: string[];
	/** Scopes clients can request (categorized object). Defaults to a single minimal read-only (tedi:read) connection scope. */
	approvedScopes?: McpServerApprovedScopes;
	/** Callback URLs pre-approved for pre-registered OAuth clients. */
	approvedCallbackUrls?: string[];
	/** Enable DCR as a compatibility fallback for clients without CIMD support. */
	dynamicRegistration?: McpServerDynamicRegistration;
	/** Enable CIMD as the preferred AIH MCP client registration path. */
	cimdSettings?: CimdSettings;
	/** Optional AIH token/session lifetime settings. */
	sessionSettings?: McpServerSessionSettings;
	/** Operator-facing tags in Descope. */
	tags?: string[];
	/** Square logo shown in Descope consent/client surfaces. */
	logo?: string;
	/** Override the login page URL — inbound apps must use an `inbound-apps-*-consent` flow */
	loginPageURL?: string;
	/** Always rewritten to false by `hardenDescopeMcpServerRegistration`. */
	skipConsentScreen?: boolean;
	/** Ask Descope to attach all authorization metadata to generated tokens. */
	forceAddAllAuthorizationInfo?: boolean;
}

export interface McpServerDynamicRegistration {
	enabled?: boolean;
	flowId?: string | null;
	disableApprovedScopesAsDefault?: boolean | null;
	[key: string]: unknown;
}

export interface CimdDomainPolicy {
	domainPattern: string;
	enabled?: boolean;
	[key: string]: unknown;
}

export interface CimdSettings {
	enabled?: boolean;
	domainPolicies?: {
		policies?: CimdDomainPolicy[];
		[key: string]: unknown;
	};
	[key: string]: unknown;
}

export interface McpServerSessionSettings {
	enabled?: boolean;
	refreshTokenExpiration?: number;
	sessionTokenExpiration?: number;
	keySessionTokenExpiration?: number;
	[key: string]: unknown;
}

export interface McpServerScope {
	name: string;
	description?: string;
	optional?: boolean;
	values?: string[];
	[key: string]: unknown;
}

/** Descope returns approvedScopes as a categorized object, not a flat array. */
export interface McpServerApprovedScopes {
	permissionsScopes?: McpServerScope[];
	attributesScopes?: McpServerScope[];
	connectionsScopes?: McpServerScope[];
	[key: string]: unknown;
}

export interface McpServerRecord {
	id: string;
	name: string;
	description?: string | null;
	audienceWhitelist?: string[] | null;
	approvedScopes?: McpServerApprovedScopes | null;
	approvedCallbackUrls?: string[] | null;
	dynamicRegistration?: McpServerDynamicRegistration | null;
	cimdSettings?: CimdSettings | null;
	sessionSettings?: McpServerSessionSettings | null;
	tags?: string[] | null;
	logo?: string | null;
	loginPageURL?: string | null;
	loginPageUrl?: string | null;
	skipConsentScreen?: boolean | null;
	forceAddAllAuthorizationInfo?: boolean | null;
	[key: string]: unknown;
}

export function buildMcpLoginPageURL(): string {
	return MCP_CONSENT_PAGE_URL;
}

/**
 * Default AIH CIMD domain policies for mainstream MCP assistants.
 * The MCP edge separately validates client metadata using its SSRF guards.
 */
export const MAINSTREAM_ASSISTANT_CIMD_DOMAINS = [
	"claude.ai",
	"chatgpt.com",
	"codex.openai.com",
	"mcpjam.com",
	new URL(OS_ORIGIN).hostname,
] as const;

export const DEFAULT_CIMD_DOMAIN_POLICIES: CimdDomainPolicy[] =
	MAINSTREAM_ASSISTANT_CIMD_DOMAINS.map((domainPattern) => ({
		domainPattern,
		enabled: true,
	}));

function hardenCimdSettings(
	settings: CimdSettings | null | undefined,
): CimdSettings {
	const policies = settings?.domainPolicies?.policies ?? [];
	const managedDomains = new Set(MAINSTREAM_ASSISTANT_CIMD_DOMAINS);
	const customPolicies = policies.filter(
		(policy) =>
			!managedDomains.has(
				policy.domainPattern as (typeof MAINSTREAM_ASSISTANT_CIMD_DOMAINS)[number],
			),
	);
	return {
		...settings,
		enabled: settings?.enabled ?? true,
		domainPolicies: {
			...settings?.domainPolicies,
			policies: [...DEFAULT_CIMD_DOMAIN_POLICIES, ...customPolicies],
		},
	};
}

export function hardenDescopeMcpServerRegistration<T extends McpServerRecord>(
	server: T,
	_env: Pick<AihEnv, "DESCOPE_PROJECT_ID">,
): T & McpServerRecord {
	const dynamicRegistration = server.dynamicRegistration ?? {};
	return {
		...server,
		loginPageURL: buildMcpLoginPageURL(),
		dynamicRegistration: {
			...dynamicRegistration,
			// DCR is the compatibility fallback for clients without CIMD; CIMD is
			// the preferred path. Honor an explicit opt-out (`enabled: false`) so a
			// caller can prefer CIMD as primary; default to enabled when unset for
			// backward compatibility.
			enabled: dynamicRegistration.enabled ?? true,
			// The Client Registration Flow assesses both DCR and CIMD clients.
			// Preserve an operator-selected flow; it is separate from the User
			// Consent Flow controlled by `loginPageURL`.
			flowId: dynamicRegistration.flowId ?? "",
			// Least-privilege: DCR-registered clients must NOT inherit the server's
			// full approved-scope envelope as their default grant. They now request
			// scopes explicitly and fail closed otherwise. Already-registered clients
			// keep their existing grants until re-registered.
			disableApprovedScopesAsDefault: true,
		},
		cimdSettings: hardenCimdSettings(server.cimdSettings),
		// Every grant goes through the Tedix consent screen, which records the
		// organization choice the token's `tedixSelectedOrganizations` claim
		// carries. Descope still skips it when existing consent covers the
		// scopes; Connect and the CLI then use the person's newest live grant.
		skipConsentScreen: false,
	};
}

function resourceToMcpServerRecord(resource: DescopeResource): McpServerRecord {
	const settings = resource.dynamicRegistrationSettings ?? {};
	return {
		...resource,
		id: resource.id,
		name: resource.name,
		description: resource.description,
		audienceWhitelist: [resource.uri],
		approvedScopes: resource.scopes,
		dynamicRegistration: settings.dynamicRegistration,
		cimdSettings: settings.cimdSettings,
		sessionSettings: settings.sessionSettings,
		tags: settings.tags,
		loginPageURL: settings.loginPageURL,
		skipConsentScreen: settings.skipConsentScreen,
		forceAddAllAuthorizationInfo: settings.forceAddAllAuthorizationInfo,
	};
}

/**
 * Register a current OAuth MCP Resource (`RS...`). Current Descope Resources
 * own one canonical URI; callers must not pass the legacy multi-audience model.
 */
export async function registerDescopeMcpResource(
	env: AihEnv,
	params: McpServerCreateParams,
): Promise<McpServerRecord> {
	const audienceWhitelist = [
		...new Set(params.audienceWhitelist.map((value) => value.trim())),
	].filter(Boolean);
	if (audienceWhitelist.length === 0) {
		throw new Error("Descope MCP server requires at least one exact audience");
	}
	if (audienceWhitelist.length !== 1) {
		throw new Error(
			"Descope OAuth MCP Resources require exactly one canonical URI",
		);
	}
	const body = hardenDescopeMcpServerRegistration(
		{
			id: "",
			name: params.name,
			audienceWhitelist,
			// Least-privilege fallback: when a caller omits approvedScopes, default to
			// a minimal READ scope rather than full tedi access. Callers that need
			// broader consent scopes pass them explicitly (the two production callers
			// in apps/api already supply their own approvedScopes envelope).
			approvedScopes: params.approvedScopes ?? {
				connectionsScopes: [
					{ name: "tedi:read", description: "Read-only tedi access" },
				],
			},
			approvedCallbackUrls: params.approvedCallbackUrls,
			dynamicRegistration: params.dynamicRegistration,
			cimdSettings: params.cimdSettings,
			sessionSettings: params.sessionSettings,
			tags: params.tags,
			logo: params.logo,
			// `loginPageURL` controls which Descope flow runs on consent. Inbound-app
			// MCP servers MUST use one of the inbound-app variants — anything else
			// (e.g. `sign-up-or-in`) makes Descope reject the request with E102005
			// "The flow type is invalid for this operation". The Tedix OS consent
			// page runs `inbound-apps-multi-org-consent` and preselects the tenant
			// already bound to the OAuth request.
			//
			// **Domain matters**: serve the consent page from `auth.tedix.dev` (our
			// custom Descope domain), not `api.descope.com`. The dashboard sets the
			// `dct` cookie on the `tedix.dev` parent domain — that cookie is what
			// the consent flow uses to resolve the authenticated user. Hitting the
			// raw `api.descope.com` URL loses that authenticated browser context.
			loginPageURL: params.loginPageURL,
			skipConsentScreen: params.skipConsentScreen ?? false,
			forceAddAllAuthorizationInfo: params.forceAddAllAuthorizationInfo,
		},
		env,
	);

	const resource = await createDescopeResource(env, {
		name: body.name,
		description: body.description ?? undefined,
		uri: audienceWhitelist[0]!,
		type: "mcp",
		scopes: body.approvedScopes ?? undefined,
		dynamicRegistrationSettings: {
			dynamicRegistration: body.dynamicRegistration ?? undefined,
			cimdSettings: body.cimdSettings ?? undefined,
			sessionSettings: body.sessionSettings ?? undefined,
			tags: body.tags ?? undefined,
			loginPageURL: body.loginPageURL ?? undefined,
			skipConsentScreen: body.skipConsentScreen ?? undefined,
			forceAddAllAuthorizationInfo:
				body.forceAddAllAuthorizationInfo ?? undefined,
		},
	});
	return resourceToMcpServerRecord(resource);
}

/**
 * Load a single MCP server from Descope AIH by ID.
 */
export async function loadDescopeMcpServer(
	env: AihEnv,
	mcpServerId: string,
	options?: { deadline?: number; timeoutMs?: number; minAttemptMs?: number },
): Promise<McpServerRecord> {
	return resourceToMcpServerRecord(
		await loadDescopeResource(env, mcpServerId, options),
	);
}

/**
 * Update an existing MCP server in Descope AIH.
 * Note: Descope update requires the full server object (not a partial patch).
 */
export async function updateDescopeMcpServer(
	env: AihEnv,
	server: McpServerRecord,
): Promise<McpServerRecord> {
	const hardenedServer = hardenDescopeMcpServerRegistration(server, env);
	const current = await loadDescopeResource(env, server.id);
	const resource = await updateDescopeResource(env, {
		...current,
		name: hardenedServer.name,
		description: hardenedServer.description ?? undefined,
		uri: hardenedServer.audienceWhitelist?.[0] ?? current.uri,
		scopes: hardenedServer.approvedScopes ?? undefined,
		dynamicRegistrationSettings: {
			...current.dynamicRegistrationSettings,
			dynamicRegistration: hardenedServer.dynamicRegistration ?? undefined,
			cimdSettings: hardenedServer.cimdSettings ?? undefined,
			sessionSettings: hardenedServer.sessionSettings ?? undefined,
			tags: hardenedServer.tags ?? undefined,
			loginPageURL: hardenedServer.loginPageURL ?? undefined,
			skipConsentScreen: hardenedServer.skipConsentScreen ?? undefined,
			forceAddAllAuthorizationInfo:
				hardenedServer.forceAddAllAuthorizationInfo ?? undefined,
		},
	});
	return resourceToMcpServerRecord(resource);
}

/**
 * Delete an MCP server from Descope AIH by ID.
 */
export async function deleteDescopeMcpServer(
	env: AihEnv,
	mcpServerId: string,
): Promise<void> {
	await deleteDescopeResource(env, mcpServerId);
}

/**
 * Load all MCP servers in the Descope project.
 */
export async function loadAllDescopeMcpServers(
	env: AihEnv,
): Promise<McpServerRecord[]> {
	return (await loadAllDescopeResources(env)).map(resourceToMcpServerRecord);
}
