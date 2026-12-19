import { resolveStoredLoginAuth } from "./auth-resolve";
import { fileDiscoveryCache } from "./discovery-cache";
import { TedixHomeClient } from "./home-client";
import { readMcpAuthHeaders } from "./mcp-auth-headers";
import { fileNativeBootstrapCache } from "./native-bootstrap-cache";
import { resolveCliSelectors, resolveCliTarget } from "./organization-target";
import { parseOptions } from "./options";
import { callConfiguredNativeTool } from "./work-native";
import type { NativeToolContext } from "./work";

/** The wrapper observes as the owner; it never borrows a child's executor identity. */
export function createLaneReporter(
	callable = "work.report_work_agent_session_status",
	{
		timeoutMs = 60_000,
		allowExplicitCredentials = false,
		bootstrapCache = fileNativeBootstrapCache(),
	} = {},
) {
	type Connection = NativeToolContext & { client: TedixHomeClient };
	let context: Promise<Connection> | undefined;
	let selectedScope: string | undefined;

	async function connect(scope: string[]): Promise<Connection> {
		const { options } = parseOptions([...scope, "work"]);
		const { workspace } = resolveCliSelectors(options);
		const explicit = allowExplicitCredentials ? readMcpAuthHeaders() : null;
		const stored = explicit
			? undefined
			: await resolveStoredLoginAuth(workspace, { consentPrompt: false });
		const auth = explicit ?? stored?.auth;
		if (!auth)
			throw new Error(
				stored?.loginError ?? "Lane reporting needs an existing owner login",
			);
		const url = options.urlExplicit
			? options.url
			: (auth.mcpUrl ?? options.url);
		const target = resolveCliTarget({
			url,
			command: "work",
			workspace,
			organization: options.organization,
			accessToken:
				(await auth.oauthProvider?.tokens())?.access_token ??
				auth.headers.Authorization?.replace(/^Bearer\s+/i, ""),
		});
		return {
			client: new TedixHomeClient({
				url,
				headers: { ...auth.headers, ...target.headers },
				oauthProvider: auth.oauthProvider,
				discoveryCache: fileDiscoveryCache(),
				timeoutMs,
				trafficComponent: "runner-report",
			}),
			nativeCacheScope: JSON.stringify([target.workspace, auth.source]),
			workspace: target.workspace,
			mcpUrl: url,
			bootstrapCache,
		};
	}

	return {
		async report(input: Record<string, unknown>, scope: string[]) {
			const scopeKey = JSON.stringify(scope);
			if (selectedScope !== undefined && selectedScope !== scopeKey)
				throw new Error("Lane reporter organization changed");
			selectedScope = scopeKey;
			context ??= connect(scope).catch((error) => {
				context = undefined;
				selectedScope = undefined;
				throw error;
			});
			// Each in-flight call owns its native deadline and protocol sequence.
			return callConfiguredNativeTool({ ...(await context) }, callable, input);
		},
		async close() {
			await (await context?.catch(() => undefined))?.client.close();
		},
	};
}
