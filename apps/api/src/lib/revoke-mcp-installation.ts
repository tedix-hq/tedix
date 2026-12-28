import type { z } from "zod";
import type { RevokeMcpInstallationInputSchema } from "@tedix/api-contract/schemas/mcp-grant";
import {
	McpRevocationProofError,
	verifyMcpRevocationProof,
} from "@tedix/auth/mcp-installation-revocation";
import type { DbClient } from "@tedix/db/client";
import {
	getMcpConsentGrant,
	revokeMcpConsentGrant,
	revokeMcpRepeatAccessToken,
} from "@tedix/db/queries/mcp-consent/grants";
import { getMcpConsentResource } from "@tedix/db/queries/mcp-consent/verification";
import { createError, ErrorCodes } from "../rpc/orpc";
import { forgetHumanMcpProviderFacts } from "./mcp-grant";
import { releaseUnusedProviderConsent } from "./human-mcp-consent";

export async function revokeMcpInstallation(
	db: DbClient,
	env: CloudflareEnv,
	input: z.infer<typeof RevokeMcpInstallationInputSchema>,
	fetcher: typeof fetch = fetch,
) {
	const resource = await getMcpConsentResource(db, {
		resourceUrl: input.resourceUrl,
	});
	const mcpServerId = resource?.metadata?.mcpConfig?.descopeResourceId;
	if (typeof mcpServerId !== "string" || !mcpServerId)
		throw createError(ErrorCodes.NOT_FOUND, "Unknown MCP resource");
	const proof = await verifyMcpRevocationProof(
		env,
		{ ...input, mcpServerId },
		fetcher,
	).catch((error: unknown) => {
		if (error instanceof McpRevocationProofError)
			throw createError(
				ErrorCodes.UNAUTHORIZED,
				"This agent's sign-in could not be verified.",
			);
		throw error;
	});
	if ("revision" in proof) {
		const key = {
			descopeUserId: proof.descopeUserId,
			clientId: proof.clientId,
			mcpServerId,
			revision: proof.revision,
		};
		const grant = await getMcpConsentGrant(db, key);
		await revokeMcpConsentGrant(db, key);
		forgetHumanMcpProviderFacts(key);
		// Provider consent stays while another installation still uses it.
		if (grant)
			await releaseUnusedProviderConsent(db, env, {
				descopeUserId: key.descopeUserId,
				appId: grant.appId,
			});
	} else {
		// The repeat sign-in borrows another installation's grant. Its signed
		// access token must be refused even after Descope ends the refresh family.
		await revokeMcpRepeatAccessToken(db, proof);
	}
	// End only this token family.
	const body = new URLSearchParams({
		token: input.refreshToken,
		token_type_hint: "refresh_token",
		client_id: proof.clientId,
	});
	if (input.clientSecret) body.set("client_secret", input.clientSecret);
	const response = await fetcher(proof.revocationEndpoint, {
		method: "POST",
		headers: { "Content-Type": "application/x-www-form-urlencoded" },
		body,
		redirect: "manual",
		signal: AbortSignal.timeout(10_000),
	});
	if (response.status !== 200)
		throw new Error("Refresh token revocation unavailable");
	return "revision" in proof
		? { revoked: true as const, consentRevision: proof.revision }
		: { revoked: true as const, accessTokenDigest: proof.accessTokenDigest };
}
