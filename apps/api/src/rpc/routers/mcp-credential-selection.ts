import { safeExceptionTopology } from "../../lib/safe-log-metadata";
import { parseTedixMcpAudience } from "@tedix/auth/aih-audiences";
import { deleteDescopeMcpServerClient } from "@tedix/auth/aih-client";
import { getAppMetadataJson } from "@tedix/db/queries/app-records";
import { getAppBySlug, getAppBySlugForOrg } from "@tedix/db/queries/apps";
import { markExternalAgentMcpCredentialsReaped } from "@tedix/db/queries/external-agent-identity/mcp-credential-reaping";
import { isLocalExternalAgentCredential } from "@tedix/auth/external-agent-credential";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import type { requireAihEnv } from "./descope-aih-env";

export function sameScopeSet(
	left: readonly string[],
	right: readonly string[],
): boolean {
	const normalizedLeft = [...new Set(left)].sort();
	const normalizedRight = [...new Set(right)].sort();
	return (
		normalizedLeft.length === normalizedRight.length &&
		normalizedLeft.every((scope, index) => scope === normalizedRight[index])
	);
}

/**
 * The leased path's reuse selector: an active credential row whose provider
 * client is verified, carries exactly one org, principal and session tag plus
 * every required tag, no tedi tag, and exactly the desired scopes.
 */
export function selectReusableExternalAgentMcpCredential<
	TCredential extends { clientRecordId: string },
>(
	activeCredentials: readonly TCredential[],
	registeredClients: ReadonlyArray<{
		id: string;
		status?: string | null;
		scopes?: string[] | null;
		tags?: string[] | null;
	}>,
	desiredScopes: readonly string[],
	requiredTags: readonly string[],
): TCredential | null {
	return (
		activeCredentials.find((credential) => {
			const registered = registeredClients.find(
				(candidate) => candidate.id === credential.clientRecordId,
			);
			if (!registered || registered.status !== "verified") return false;
			const tags = registered.tags ?? [];
			const identityPrefixes = [
				"external-agent-org:",
				"external-agent-principal:",
				"external-agent-session:",
			];
			return (
				requiredTags.every((tag) => tags.includes(tag)) &&
				identityPrefixes.every(
					(prefix) => tags.filter((tag) => tag.startsWith(prefix)).length === 1,
				) &&
				!tags.some((tag) => tag.startsWith("tedi:")) &&
				sameScopeSet(registered.scopes ?? [], desiredScopes)
			);
		}) ?? null
	);
}

export async function resolveMcpCredentialTarget(
	context: BaseContext,
	organizationId: string,
	requestedUrl: string,
): Promise<{ mcpServerId: string; mcpServerUrl: string }> {
	let url: URL;
	try {
		url = new URL(requestedUrl);
	} catch {
		throw createError(ErrorCodes.BAD_REQUEST, "Invalid MCP server URL");
	}
	const parsedAudience = parseTedixMcpAudience(requestedUrl);
	if (
		url.protocol !== "https:" ||
		url.port ||
		url.username ||
		url.password ||
		url.pathname !== "/mcp" ||
		url.search ||
		url.hash ||
		!parsedAudience
	) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"MCP server must be an HTTPS Tedix app URL ending in /mcp",
		);
	}
	// Connect serves every organization; other apps belong to the caller's.
	const app =
		(await getAppBySlugForOrg(
			context.db,
			parsedAudience.slug,
			organizationId,
		)) ??
		(await getAppBySlug(context.db, parsedAudience.slug).then((candidate) =>
			candidate &&
			getAppMetadataJson(candidate)?.mcpConfig?.multiOrgConsent === true
				? candidate
				: undefined,
		));
	if (!app) throw createError(ErrorCodes.NOT_FOUND, "MCP app not found");
	const metadata = getAppMetadataJson(app);
	const mcpServerId =
		typeof metadata?.mcpConfig?.descopeResourceId === "string"
			? metadata.mcpConfig.descopeResourceId
			: null;
	if (!mcpServerId) {
		throw createError(
			ErrorCodes.CONFLICT,
			"MCP app is missing a Descope AIH resource id",
		);
	}
	return {
		mcpServerId,
		mcpServerUrl: `https://${url.hostname.toLowerCase()}/mcp`,
	};
}

export async function invalidateMcpClientCache(
	env: CloudflareEnv,
	mcpServerId: string,
): Promise<void> {
	if (!env.MCP_SERVICE) return;
	await env.MCP_SERVICE.fetch(
		new Request("https://internal/__internal/invalidate-scope-cache", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"X-Service-Binding": "true",
			},
			body: JSON.stringify({ mcpServerId }),
		}),
	).catch(() => undefined);
}

/**
 * Delete a revoked credential's Descope client and record that cleanup
 * finished. A failed delete leaves cleanup unfinished, so the hourly reaper
 * retries it instead of orphaning the client.
 */
export async function deleteRevokedExternalAgentMcpClient(
	context: BaseContext,
	aihEnv: ReturnType<typeof requireAihEnv> | null,
	mcpServerId: string,
	clientRecordId: string,
): Promise<void> {
	if (!aihEnv && !isLocalExternalAgentCredential(clientRecordId)) return;
	try {
		if (aihEnv && !isLocalExternalAgentCredential(clientRecordId))
			await deleteDescopeMcpServerClient(aihEnv, {
				id: clientRecordId,
				mcpServerId,
			});
		await markExternalAgentMcpCredentialsReaped(context.db, {
			clientRecordIds: [clientRecordId],
			revokedAt: new Date().toISOString(),
		});
	} catch (error) {
		console.error(
			"[ExternalAgentIdentity] revoked MCP client cleanup left for the reaper",
			{ exception: safeExceptionTopology(error) },
		);
	}
}
