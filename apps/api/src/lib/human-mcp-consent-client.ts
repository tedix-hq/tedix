import { searchDescopeMcpServerClients } from "@tedix/auth/aih-client";
import type { DbClient } from "@tedix/db/client";
import { getMcpConsentResource } from "@tedix/db/queries/mcp-consent/verification";
import { registeredResourceScopes } from "./mcp-grant";

/**
 * Where a sign-in lives, derived from the client's approved callbacks: a
 * loopback redirect means a native app on this machine; anything else is a
 * browser-hosted agent. Unknown stays null rather than guessed.
 */
function signInDevice(client: Record<string, unknown>): string | null {
	const urls = [
		client.approvedCallbackUrls,
		client.redirectUris,
		client.redirect_uris,
	].find((value): value is unknown[] => Array.isArray(value));
	if (!urls) return null;
	const callbacks = urls.filter(
		(url): url is string => typeof url === "string" && URL.canParse(url),
	);
	if (callbacks.length === 0) return null;
	return callbacks.some((url) => {
		const host = new URL(url).hostname;
		return host === "localhost" || host === "127.0.0.1" || host === "[::1]";
	})
		? "app"
		: "browser";
}

export async function verifiedHumanClient(
	db: DbClient,
	env: CloudflareEnv,
	clientReference: string,
	resourceUrl: string,
): Promise<{
	appId: string;
	clientId: string;
	clientName: string | null;
	device: string | null;
	mcpServerId: string;
	supportedScopes: Set<string>;
	resource: NonNullable<Awaited<ReturnType<typeof getMcpConsentResource>>>;
} | null> {
	const resource = await getMcpConsentResource(db, { resourceUrl });
	const config = resource?.metadata?.mcpConfig;
	const mcpServerId = config?.descopeResourceId;
	if (!resource || typeof mcpServerId !== "string" || !mcpServerId) {
		return null;
	}
	const supportedScopes = await registeredResourceScopes(
		db,
		env,
		resource,
		mcpServerId,
		resourceUrl,
	);
	if (!supportedScopes) return null;
	// Descope redirects expose an app ID even when referrer policy hides client_id.
	// Treat either value only as a lookup key; persist the verified canonical ID.
	const byAppId = /^TPA[A-Za-z0-9_-]{1,252}$/.test(clientReference);
	const clients = await searchDescopeMcpServerClients(env, {
		mcpServerId,
		...(byAppId ? {} : { clientId: clientReference }),
	});
	const matches = clients.filter(
		(client) =>
			client.mcpServerId === mcpServerId &&
			(byAppId
				? client.id === clientReference
				: (client.clientId ?? client.client_id) === clientReference) &&
			(client.clientId ?? client.client_id) &&
			client.status === "verified",
	);
	if (matches.length !== 1) return null;
	return {
		resource,
		appId: matches[0]!.id,
		clientId: (matches[0]!.clientId ?? matches[0]!.client_id)!,
		clientName: matches[0]!.name ?? null,
		device: signInDevice(matches[0]!),
		mcpServerId,
		supportedScopes,
	};
}
