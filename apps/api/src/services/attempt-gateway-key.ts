import {
	signKernelWsTokenPayload,
	verifySignedTokenPayload,
} from "../kernel/ws-token";

/** How long an Attempt's gateway key lasts; every call also needs the Attempt live. */
export const ATTEMPT_GATEWAY_KEY_SECONDS = 4 * 60 * 60;
const KEY_SCOPE = "work-attempt:gateway";

/** Where the relay answers, under the API origin. */
export const ATTEMPT_GATEWAY_PATH = "/work-attempts/gateway/v1";

type GatewayKeyEnv = {
	API_URL?: string;
	PLATFORM_SERVICE_TOKEN?: string;
};

export interface AttemptGatewayClaims {
	orgId: string;
	workItemId: string;
	attemptId: string;
	provider: string;
	model: string;
}

/**
 * A key for Tedix's relay to the organization's gateway, signed for one
 * Attempt, gateway and model. It carries no gateway key.
 */
export async function mintAttemptGatewayKey(
	env: GatewayKeyEnv,
	claims: AttemptGatewayClaims,
	now = Date.now(),
): Promise<{ baseUrl: string; apiKey: string; expiresAt: string }> {
	if (!env.PLATFORM_SERVICE_TOKEN || !env.API_URL)
		throw new Error("The gateway relay is not configured");
	const exp = now + ATTEMPT_GATEWAY_KEY_SECONDS * 1000;
	return {
		baseUrl: new URL(ATTEMPT_GATEWAY_PATH, env.API_URL).toString(),
		apiKey: await signKernelWsTokenPayload(
			{ scope: KEY_SCOPE, ...claims, exp },
			env.PLATFORM_SERVICE_TOKEN,
		),
		expiresAt: new Date(exp).toISOString(),
	};
}

export async function verifyAttemptGatewayKey(
	env: GatewayKeyEnv,
	key: string,
	now: number,
): Promise<AttemptGatewayClaims | null> {
	const payload = await verifySignedTokenPayload(
		key,
		env.PLATFORM_SERVICE_TOKEN ?? "",
	);
	if (
		payload?.scope !== KEY_SCOPE ||
		typeof payload.exp !== "number" ||
		payload.exp <= now
	)
		return null;
	const claim = (name: keyof AttemptGatewayClaims) => {
		const value = payload[name];
		return typeof value === "string" ? value : "";
	};
	const claims: AttemptGatewayClaims = {
		orgId: claim("orgId"),
		workItemId: claim("workItemId"),
		attemptId: claim("attemptId"),
		provider: claim("provider"),
		model: claim("model"),
	};
	return Object.values(claims).every(Boolean) ? claims : null;
}
