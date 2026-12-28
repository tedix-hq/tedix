import { isRecord } from "@tedix/api-contract/utils/is-record";
import { TEDIX_CONNECT_MCP_URL } from "./oauth-scope-selection";

export type AgentHostGrant = {
	accessToken: string;
	refreshToken?: string;
	clientSecret?: string;
};

function grant(
	value: unknown,
	forRemoval: boolean,
): AgentHostGrant | undefined {
	if (!isRecord(value)) return;
	const tokens = isRecord(value.token_response)
		? value.token_response
		: isRecord(value.tokens)
			? value.tokens
			: value;
	const accessToken =
		tokens.access_token ?? tokens.accessToken ?? tokens.access;
	if (typeof accessToken !== "string") return;
	let claims: Record<string, unknown>;
	try {
		claims = JSON.parse(
			Buffer.from(accessToken.split(".")[1]!, "base64url").toString(),
		);
	} catch {
		return;
	}
	if (!isRecord(claims)) return;
	const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
	if (
		!audiences.includes(TEDIX_CONNECT_MCP_URL) ||
		claims.token_type !== "access_token" ||
		typeof claims.dci !== "string" ||
		!claims.dci
	)
		return;
	// A repeat sign-in can skip consent. The server verifies the access
	// token on get_profile. Only revocation needs the installation revision.
	if (!forRemoval) return { accessToken };
	if (
		typeof claims.tedixConsentRevision !== "string" ||
		!claims.tedixConsentRevision
	)
		throw new Error(
			"Tedix can’t end this sign-in automatically. Disconnect Tedix in the agent’s settings, then try Remove Tedix again.",
		);
	const refreshToken =
		tokens.refresh_token ?? tokens.refreshToken ?? tokens.refresh;
	if (typeof refreshToken !== "string" || !refreshToken)
		throw new Error(
			"The agent's Tedix refresh token is missing; its connection was kept.",
		);
	const clientSecret = value.client_secret ?? value.clientSecret;
	return {
		accessToken,
		refreshToken,
		...(typeof clientSecret === "string" ? { clientSecret } : {}),
	};
}

export function visitAgentHostGrants(
	value: unknown,
	found: AgentHostGrant[],
	mode: "inspect" | "revoke" | "clean" = "inspect",
): unknown {
	const current = grant(value, mode !== "inspect");
	if (current) {
		found.push(current);
		return mode === "clean" ? undefined : value;
	}
	if (Array.isArray(value))
		return value.flatMap((child) => {
			const kept = visitAgentHostGrants(child, found, mode);
			return kept === undefined ? [] : [kept];
		});
	if (!isRecord(value)) return value;
	return Object.fromEntries(
		Object.entries(value).flatMap(([key, child]) => {
			const kept = visitAgentHostGrants(child, found, mode);
			return kept === undefined ? [] : [[key, kept]];
		}),
	);
}
