import { ORPCError } from "@orpc/server";
import { parseTedixMcpAudience } from "@tedix/auth/aih-audiences";
import {
	createDescopeMcpServerClient,
	deleteDescopeMcpServerClient,
} from "@tedix/auth/aih-client";
import { exchangeAihClientCredentials } from "@tedix/auth/aih-token";
import { isPlatformPrincipal } from "@tedix/auth/types";
import { getAppMetadataJson } from "@tedix/db/queries/app-records";
import { getAppBySlugForOrg, getAppByUniqueSlug } from "@tedix/db/queries/apps";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { hasRequiredScope, withAuthorization } from "../orpc-authorization";
import { requireAihEnv } from "./descope-aih-env";
import { authedOs } from "./descope-aih-shared";

const TEDIX_UNIFIED_MCP_URL = "https://tedix-unified.mcp.tedix.dev/mcp";
const CI_MCP_SCOPE = "platform:admin";

function normalizedUrl(value: string): string {
	const url = new URL(value);
	url.hash = "";
	url.search = "";
	return url.toString().replace(/\/+$/, "");
}

function appSlugFromMcpUrl(value: string): string | null {
	return parseTedixMcpAudience(normalizedUrl(value))?.slug ?? null;
}

async function resolveCiMcpCredentialTarget(
	context: BaseContext,
	mcpServerUrl: string,
): Promise<{ appSlug: string; mcpServerId: string }> {
	const appSlug = appSlugFromMcpUrl(mcpServerUrl);
	if (!appSlug) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"CI MCP credential target must be a Tedix MCP app URL",
		);
	}

	// Non-platform callers are checked before the lookup, and a missing app
	// fails like another organization's app, so slug existence never leaks.
	const isPlatform = isPlatformPrincipal(context);
	if (!isPlatform) {
		if (
			appSlug !== "tedix-unified" ||
			normalizedUrl(mcpServerUrl) !== TEDIX_UNIFIED_MCP_URL
		) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"CI MCP credential issuance is limited to Tedix Unified release smoke",
			);
		}
		if (context.authType !== "apikey") {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"CI MCP credential issuance requires API-key automation",
			);
		}
		if (!hasRequiredScope(context, "apps:write")) {
			throw createError(ErrorCodes.FORBIDDEN, "Scope 'apps:write' required");
		}
	}

	const app = isPlatform
		? await getAppByUniqueSlug(context.db, appSlug)
		: context.organizationId
			? await getAppBySlugForOrg(context.db, appSlug, context.organizationId)
			: null;
	if (!app && !isPlatform) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"CI MCP credential target must belong to the API key organization",
		);
	}
	if (!app) {
		throw createError(ErrorCodes.NOT_FOUND, "MCP app not found");
	}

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

	return { appSlug, mcpServerId };
}

export const issueCiMcpCredentialProcedure = authedOs.issueCiMcpCredential
	.use(withAuthorization("platform:admin", "apps:write"))
	.handler(async ({ input, context }) => {
		// The Descope helpers throw plain Error; without mapping, any throw here
		// surfaces as a raw oRPC 500 with no diagnosable message. Rethrow as
		// createError (same pattern as createMcpClientProcedure), passing through
		// deliberate ORPCErrors from resolveCiMcpCredentialTarget/requireAihEnv.
		try {
			const aihEnv = requireAihEnv(context.env);
			const { appSlug, mcpServerId } = await resolveCiMcpCredentialTarget(
				context,
				input.mcpServerUrl,
			);
			const runId = context.headers.get("X-GitHub-Run-Id") ?? Date.now();
			const client = await createDescopeMcpServerClient(aihEnv, {
				forceAddAllAuthorizationInfo: true,
				mcpServerId,
				name: input.clientName ?? `Tedix CI release smoke ${runId}`,
				scopes: [CI_MCP_SCOPE],
				tags: [
					"ci",
					"ci:release-smoke",
					"release-smoke",
					"kernel-live-proof",
					`app:${appSlug}`,
					`github-run:${runId}`,
				],
			});

			try {
				const token = await exchangeAihClientCredentials(
					{ DESCOPE_PROJECT_ID: aihEnv.DESCOPE_PROJECT_ID },
					input.mcpServerUrl,
					client.clientId,
					client.clientSecret,
				);
				return {
					accessToken: token.accessToken,
					clientId: client.id,
					expiresIn: token.expiresIn,
					mcpServerId,
				};
			} catch (error) {
				await deleteDescopeMcpServerClient(aihEnv, {
					id: client.id,
					mcpServerId,
				}).catch(() => {});
				throw error;
			}
		} catch (error) {
			if (error instanceof ORPCError) throw error;
			throw createError(
				ErrorCodes.BAD_GATEWAY,
				error instanceof Error
					? `CI MCP credential issuance failed: ${error.message}`
					: "CI MCP credential issuance failed",
			);
		}
	});

export const deleteCiMcpCredentialClientProcedure =
	authedOs.deleteCiMcpCredentialClient
		.use(withAuthorization("platform:admin", "apps:write"))
		.handler(async ({ input, context }) => {
			const aihEnv = requireAihEnv(context.env);
			const { mcpServerId } = await resolveCiMcpCredentialTarget(
				context,
				input.mcpServerUrl,
			);
			if (input.mcpServerId !== mcpServerId) {
				throw createError(
					ErrorCodes.FORBIDDEN,
					"CI MCP credential client does not belong to the requested MCP server",
				);
			}
			try {
				await deleteDescopeMcpServerClient(aihEnv, {
					id: input.clientId,
					mcpServerId,
				});
			} catch (error) {
				throw createError(
					ErrorCodes.BAD_GATEWAY,
					error instanceof Error
						? `CI MCP credential client delete failed: ${error.message}`
						: "CI MCP credential client delete failed",
				);
			}
			return { success: true as const };
		});
