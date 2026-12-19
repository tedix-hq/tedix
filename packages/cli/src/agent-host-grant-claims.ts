import { hostStores } from "./agent-host-credential-stores";
import {
	visitAgentHostGrants,
	type AgentHostGrant,
} from "./agent-host-grant-tokens";
import type { RemovableHost } from "./agent-host-remove";

export type AgentHostGrantClaim = {
	/** The grant revision this installation's token carries. */
	revision: string;
	/** The OAuth client id (`azp`); per-install for DCR, shared for CIMD. */
	clientId: string;
	/** Descope consent id (`dci`) when the token carries one. */
	consentId: string;
};

function signInClaims(accessToken: string): AgentHostGrantClaim | undefined {
	try {
		const claims = JSON.parse(
			Buffer.from(accessToken.split(".")[1]!, "base64url").toString(),
		) as Record<string, unknown>;
		const revision = claims.tedixConsentRevision;
		if (typeof revision !== "string" || !revision) return;
		const clientId = claims.azp;
		const consentId = claims.dci;
		return {
			revision,
			clientId: typeof clientId === "string" ? clientId : "",
			consentId: typeof consentId === "string" ? consentId : "",
		};
	} catch {
		return;
	}
}

/**
 * The Tedix sign-ins this Mac's agent host currently holds, read from the
 * tokens it stores. `includeKeychain: false` reads only file and database
 * stores, for callers that must never raise a Keychain prompt.
 */
export async function readAgentHostGrantClaims(
	host: RemovableHost,
	options: { env?: NodeJS.ProcessEnv; includeKeychain?: boolean } = {},
): Promise<AgentHostGrantClaim[]> {
	const stores = await hostStores(
		host,
		options.env ?? process.env,
		false,
		options.includeKeychain ?? true,
	);
	const claims = new Map<string, AgentHostGrantClaim>();
	for (const store of stores) {
		const found: AgentHostGrant[] = [];
		visitAgentHostGrants(store.read(), found);
		for (const token of found) {
			const claim = signInClaims(token.accessToken);
			if (claim) claims.set(`${claim.clientId}:${claim.revision}`, claim);
		}
	}
	return [...claims.values()];
}
