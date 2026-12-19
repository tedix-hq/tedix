import {
	HostDelegationSchema,
	type HostDelegation,
} from "@tedix/api-contract/schemas/host-delegation";
import * as jose from "jose";
import {
	EMBEDDED_SESSION_SURFACES,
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
import {
	readPortableRoute,
	type SignedPortableRoute,
} from "./signed-portable-route";

function readSurface(value: unknown): EmbeddedSessionSurface | undefined {
	return EMBEDDED_SESSION_SURFACES.includes(value as EmbeddedSessionSurface)
		? (value as EmbeddedSessionSurface)
		: undefined;
}

export interface GatewayBrowserTokenClaims {
	allowedOrigin?: string;
	exp: number;
	iat: number;
	iss: typeof GATEWAY_BROWSER_TOKEN_ISSUER;
	aud: typeof GATEWAY_BROWSER_TOKEN_AUDIENCE;
	scope: typeof GATEWAY_BROWSER_TOKEN_SCOPE;
	sub: string;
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
	surface?: EmbeddedSessionSurface;
	defaultModelRef?: string;
	visitorTurnsPerHour?: number;
	originTurnsPerHour?: number;
	tediId: string;
	tenantId?: string;
	typ: typeof GATEWAY_BROWSER_TOKEN_TYPE;
}

export async function verifyGatewayBrowserToken(
	token: string,
	options: {
		expectedTediId: string;
		expectedTenantId?: string | null;
		secret: string;
	},
): Promise<GatewayBrowserTokenClaims> {
	try {
		const result = await jose.jwtVerify(token, signingKey(options.secret), {
			audience: GATEWAY_BROWSER_TOKEN_AUDIENCE,
			issuer: GATEWAY_BROWSER_TOKEN_ISSUER,
		});
		const payload = result.payload as Record<string, unknown>;
		const claims = normalizeGatewayBrowserClaims(payload);

		if (claims.tediId !== options.expectedTediId) {
			throw new GatewayBrowserTokenError(
				"Gateway browser token tedi scope mismatch",
				"TEDI_SCOPE_MISMATCH",
			);
		}
		if (
			options.expectedTenantId &&
			claims.tenantId !== options.expectedTenantId
		) {
			throw new GatewayBrowserTokenError(
				"Gateway browser token tenant scope mismatch",
				"TENANT_SCOPE_MISMATCH",
			);
		}

		return claims;
	} catch (error) {
		if (error instanceof GatewayBrowserTokenError) throw error;
		throw new GatewayBrowserTokenError(
			"Gateway browser token validation failed",
			"VALIDATION_FAILED",
			error,
		);
	}
}

/** Decode only to select the expected Tedi scope; signature verification follows. */
export async function verifyOsPortableBrowserToken(
	token: string,
	secret: string,
): Promise<GatewayBrowserTokenClaims> {
	let tediId: unknown;
	try {
		tediId = jose.decodeJwt(token).tediId;
	} catch {
		throw new GatewayBrowserTokenError(
			"Invalid portable capability",
			"VALIDATION_FAILED",
		);
	}
	if (typeof tediId !== "string" || !/^[0-9a-f-]{36}$/i.test(tediId))
		throw new GatewayBrowserTokenError(
			"Invalid portable Tedi scope",
			"TEDI_SCOPE_MISMATCH",
		);
	return verifyGatewayBrowserToken(token, { expectedTediId: tediId, secret });
}

function normalizeGatewayBrowserClaims(
	payload: Record<string, unknown>,
): GatewayBrowserTokenClaims {
	if (payload.typ !== GATEWAY_BROWSER_TOKEN_TYPE) {
		throw new GatewayBrowserTokenError(
			"Gateway browser token type mismatch",
			"TYPE_MISMATCH",
		);
	}
	if (payload.scope !== GATEWAY_BROWSER_TOKEN_SCOPE) {
		throw new GatewayBrowserTokenError(
			"Gateway browser token scope mismatch",
			"SCOPE_MISMATCH",
		);
	}
	if (typeof payload.sub !== "string" || !payload.sub) {
		throw new GatewayBrowserTokenError(
			"Gateway browser token is missing subject",
			"MISSING_SUBJECT",
		);
	}
	if (typeof payload.tediId !== "string" || !payload.tediId) {
		throw new GatewayBrowserTokenError(
			"Gateway browser token is missing tedi scope",
			"MISSING_TEDI_SCOPE",
		);
	}
	if (typeof payload.exp !== "number" || typeof payload.iat !== "number") {
		throw new GatewayBrowserTokenError(
			"Gateway browser token is missing timestamps",
			"MISSING_TIMESTAMPS",
		);
	}

	const hostDelegation =
		payload.hostDelegation === undefined
			? undefined
			: HostDelegationSchema.parse(payload.hostDelegation);
	if (
		hostDelegation &&
		(hostDelegation.expiresAt < payload.exp ||
			hostDelegation.expiresAt <= Math.floor(Date.now() / 1000))
	)
		throw new GatewayBrowserTokenError(
			"Invalid delegation expiry",
			"INVALID_DELEGATION",
		);
	const portableRoute = readPortableRoute(payload.portableRoute);
	return {
		...(hostDelegation ? { hostDelegation } : {}),
		...(typeof payload.allowedOrigin === "string"
			? { allowedOrigin: payload.allowedOrigin }
			: {}),
		aud: GATEWAY_BROWSER_TOKEN_AUDIENCE,
		exp: payload.exp,
		iat: payload.iat,
		iss: GATEWAY_BROWSER_TOKEN_ISSUER,
		scope: GATEWAY_BROWSER_TOKEN_SCOPE,
		sub: payload.sub,
		...(typeof payload.sessionKey === "string"
			? { sessionKey: payload.sessionKey }
			: {}),
		...(typeof payload.hostOrganizationId === "string"
			? { hostOrganizationId: payload.hostOrganizationId }
			: {}),
		...(typeof payload.hostOrganizationLabel === "string"
			? { hostOrganizationLabel: payload.hostOrganizationLabel }
			: {}),
		...(typeof payload.hostRole === "string"
			? { hostRole: payload.hostRole }
			: {}),
		...(typeof payload.hostTenantArgument === "string"
			? { hostTenantArgument: payload.hostTenantArgument }
			: {}),
		...(typeof payload.hostTenantNamespace === "string"
			? { hostTenantNamespace: payload.hostTenantNamespace }
			: {}),
		...(typeof payload.hostUserId === "string"
			? { hostUserId: payload.hostUserId }
			: {}),
		...(typeof payload.hostUserLabel === "string"
			? { hostUserLabel: payload.hostUserLabel }
			: {}),
		...(typeof payload.providerAppId === "string"
			? { providerAppId: payload.providerAppId }
			: {}),
		...(typeof payload.providerAppName === "string"
			? { providerAppName: payload.providerAppName }
			: {}),
		...(typeof payload.providerInstallationId === "string"
			? { providerInstallationId: payload.providerInstallationId }
			: {}),
		...(Array.isArray(payload.portableWebMcpCallables) &&
		payload.portableWebMcpCallables.length <= 100 &&
		payload.portableWebMcpCallables.every(
			(value) =>
				typeof value === "string" &&
				/^[a-z][a-z0-9_]{1,127}\.[a-z][a-z0-9_]{1,127}$/.test(value),
		)
			? { portableWebMcpCallables: payload.portableWebMcpCallables as string[] }
			: {}),
		...(portableRoute ? { portableRoute } : {}),
		...(Array.isArray(payload.embeddedAssistantCallables) &&
		payload.embeddedAssistantCallables.length <= 100 &&
		payload.embeddedAssistantCallables.every(
			(value) =>
				typeof value === "string" &&
				/^[a-z][a-z0-9_]{1,127}\.[a-z][a-z0-9_]{1,127}$/.test(value),
		)
			? {
					embeddedAssistantCallables:
						payload.embeddedAssistantCallables as string[],
				}
			: {}),
		...(isHostConversationContext(payload.hostConversationContext)
			? { hostConversationContext: payload.hostConversationContext }
			: {}),
		// An unknown or absent surface reads as `host`: the conservative default,
		// and what every token minted before this claim existed means.
		...(readSurface(payload.surface)
			? { surface: readSurface(payload.surface) }
			: {}),
		// Absent on every token minted before this claim existed, which reads as
		// "no configured default" and leaves the tedi's own model in charge.
		...(readModelRef(payload.defaultModelRef)
			? { defaultModelRef: payload.defaultModelRef as string }
			: {}),
		// Absent on tokens minted before these claims existed: the runtime then
		// applies its platform default rather than skipping the quota.
		...(readTurnLimit(payload.visitorTurnsPerHour)
			? { visitorTurnsPerHour: payload.visitorTurnsPerHour as number }
			: {}),
		...(readTurnLimit(payload.originTurnsPerHour)
			? { originTurnsPerHour: payload.originTurnsPerHour as number }
			: {}),
		tediId: payload.tediId,
		...(typeof payload.tenantId === "string"
			? { tenantId: payload.tenantId }
			: {}),
		typ: GATEWAY_BROWSER_TOKEN_TYPE,
	};
}

function isHostConversationContext(
	value: unknown,
): value is HostConversationContext {
	if (!value || typeof value !== "object") return false;
	const context = value as Record<string, unknown>;
	return (
		typeof context.kind === "string" &&
		/^[a-z][a-z0-9_]{1,63}$/.test(context.kind) &&
		typeof context.reference === "string" &&
		context.reference.length > 0 &&
		context.reference.length <= 200 &&
		(context.label === undefined ||
			(typeof context.label === "string" && context.label.length <= 300))
	);
}
