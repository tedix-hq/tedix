import {
	HostDelegationSchema,
	type HostDelegation,
} from "@tedix/api-contract/schemas/host-delegation";
import * as jose from "jose";
import {
	GATEWAY_BROWSER_TOKEN_AUDIENCE,
	GATEWAY_BROWSER_TOKEN_ISSUER,
	GATEWAY_BROWSER_TOKEN_SCOPE,
	GATEWAY_BROWSER_TOKEN_TYPE,
	GatewayBrowserTokenError,
	type EmbeddedSessionSurface,
	type HostConversationContext,
	readModelRef,
	readTurnLimit,
	signingKey,
} from "./gateway-browser-token-shared";
import type { SignedPortableRoute } from "./signed-portable-route";

export interface GatewayBrowserTokenInput {
	allowedOrigin?: string;
	expiresAt: number;
	issuedAt?: number;
	secret: string;
	subject: string;
	sessionKey?: string;
	hostOrganizationId?: string;
	hostOrganizationLabel?: string;
	hostRole?: string;
	hostTenantArgument?: string;
	hostTenantNamespace?: string;
	hostUserId?: string;
	hostUserLabel?: string;
	providerAppId?: string;
	providerAppName?: string;
	providerInstallationId?: string;
	hostDelegation?: HostDelegation;
	portableWebMcpCallables?: string[];
	portableRoute?: SignedPortableRoute;
	embeddedAssistantCallables?: string[];
	hostConversationContext?: HostConversationContext;
	/**
	 * Which product surface opened this session. The runtime reads it instead of
	 * inspecting `allowedOrigin`, so first-party behaviour is a stated property
	 * of the session rather than a hostname suffix.
	 */
	surface?: EmbeddedSessionSurface;
	/**
	 * The model this session routes at when the user picks nothing, resolved
	 * from D1 config and already checked against the model catalog. Signed so
	 * the runtime honours an operator's default without trusting the browser.
	 */
	defaultModelRef?: string;
	/**
	 * Per-hour embedded turn ceilings resolved from D1 config at mint. Absent
	 * means the runtime's platform default; the runtime never reads a limit
	 * from the browser.
	 */
	visitorTurnsPerHour?: number;
	originTurnsPerHour?: number;
	tediId: string;
	tenantId?: string | null;
}

export async function issueGatewayBrowserToken(
	input: GatewayBrowserTokenInput,
): Promise<string> {
	const now = input.issuedAt ?? Math.floor(Date.now() / 1000);
	const payload: Record<string, unknown> = {
		scope: GATEWAY_BROWSER_TOKEN_SCOPE,
		tediId: input.tediId,
		typ: GATEWAY_BROWSER_TOKEN_TYPE,
	};
	if (input.allowedOrigin) payload.allowedOrigin = input.allowedOrigin;
	if (input.sessionKey) payload.sessionKey = input.sessionKey;
	if (input.hostOrganizationId)
		payload.hostOrganizationId = input.hostOrganizationId;
	if (input.hostOrganizationLabel)
		payload.hostOrganizationLabel = input.hostOrganizationLabel;
	if (input.hostRole) payload.hostRole = input.hostRole;
	if (input.hostTenantArgument)
		payload.hostTenantArgument = input.hostTenantArgument;
	if (input.hostTenantNamespace)
		payload.hostTenantNamespace = input.hostTenantNamespace;
	if (input.hostUserId) payload.hostUserId = input.hostUserId;
	if (input.hostUserLabel) payload.hostUserLabel = input.hostUserLabel;
	if (input.providerAppId) payload.providerAppId = input.providerAppId;
	if (input.providerAppName) payload.providerAppName = input.providerAppName;
	if (input.providerInstallationId)
		payload.providerInstallationId = input.providerInstallationId;
	if (input.portableWebMcpCallables?.length)
		payload.portableWebMcpCallables = input.portableWebMcpCallables;
	if (input.portableRoute) payload.portableRoute = input.portableRoute;
	if (input.embeddedAssistantCallables?.length)
		payload.embeddedAssistantCallables = input.embeddedAssistantCallables;
	if (input.hostConversationContext)
		payload.hostConversationContext = input.hostConversationContext;
	if (input.surface) payload.surface = input.surface;
	if (readModelRef(input.defaultModelRef))
		payload.defaultModelRef = input.defaultModelRef;
	if (readTurnLimit(input.visitorTurnsPerHour))
		payload.visitorTurnsPerHour = input.visitorTurnsPerHour;
	if (readTurnLimit(input.originTurnsPerHour))
		payload.originTurnsPerHour = input.originTurnsPerHour;
	if (input.tenantId) payload.tenantId = input.tenantId;
	if (input.hostDelegation) {
		const delegation = HostDelegationSchema.parse(input.hostDelegation);
		if (delegation.expiresAt <= now || input.expiresAt > delegation.expiresAt)
			throw new GatewayBrowserTokenError(
				"Invalid delegation expiry",
				"INVALID_DELEGATION",
			);
		payload.hostDelegation = delegation;
	}

	return new jose.SignJWT(payload)
		.setProtectedHeader({ alg: "HS256", typ: "JWT" })
		.setIssuer(GATEWAY_BROWSER_TOKEN_ISSUER)
		.setAudience(GATEWAY_BROWSER_TOKEN_AUDIENCE)
		.setSubject(input.subject)
		.setIssuedAt(now)
		.setExpirationTime(input.expiresAt)
		.sign(signingKey(input.secret));
}
