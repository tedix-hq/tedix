import {
	hostStores,
	type AgentHostCredentialStore,
} from "./agent-host-credential-stores";
import {
	visitAgentHostGrants,
	type AgentHostGrant,
} from "./agent-host-grant-tokens";
import { TedixHomeClient } from "./home-client";
import type { FetchLike } from "./home-client-options";
import { TEDIX_CONNECT_MCP_URL } from "./oauth-scope-selection";

/** Read with the agent's existing credential, without renewing it or requesting consent. */
export async function readAgentHostProfile(
	host: "devin" | "opencode",
	options: {
		env?: NodeJS.ProcessEnv;
		fetcher?: FetchLike;
		stores?: AgentHostCredentialStore[];
	} = {},
): Promise<unknown> {
	const stores =
		options.stores ??
		(await hostStores(host, options.env ?? process.env, true));
	const tokens = () => {
		const found: AgentHostGrant[] = [];
		for (const store of stores) visitAgentHostGrants(store.read(), found);
		return [...new Set(found.map((item) => item.accessToken))];
	};
	const before = tokens();
	if (host === "opencode" && !before.length)
		throw new Error(
			"Found no Tedix sign-in for OpenCode. Update OpenCode to 1.18.29 or newer, connect it to Tedix again, then check again.",
		);
	if (before.length !== 1)
		throw new Error(
			`Could not identify one Tedix sign-in for ${host}. Check its connection inside the agent.`,
		);
	const client = new TedixHomeClient({
		url: TEDIX_CONNECT_MCP_URL,
		headers: { Authorization: `Bearer ${before[0]}` },
		timeoutMs: 30_000,
		fetch: options.fetcher,
	});
	try {
		const result = await client.rawRequest(
			"tools/call",
			{ name: "get_profile", arguments: {} },
			{ signal: AbortSignal.timeout(30_000) },
		);
		if (JSON.stringify(tokens()) !== JSON.stringify(before))
			throw new Error(`The Tedix sign-in in ${host} changed. Check again.`);
		return result;
	} finally {
		await client.close();
	}
}
