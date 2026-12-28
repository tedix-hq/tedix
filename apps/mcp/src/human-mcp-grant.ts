import { hasResourceAudience } from "@tedix/auth/resource-audience";
import { extractJwtScopes, type JWTPayload } from "@tedix/auth/types";
import {
	checkHumanMcpGrant,
	type HumanMcpGrantCheckOptions,
	type HumanMcpSelectionResult,
	type MultiOrgMcpSelection,
} from "./human-mcp-grant-cache";

type HumanMcpSelectionConfig = HumanMcpGrantCheckOptions & {
	audience: string;
	accessTokenDigest?: string;
	mcpServerId: string;
	tenantId?: string;
	multiOrganization?: boolean;
	/** Explicit organization routing target; loads that membership only. */
	targetOrganization?: string;
};

/** Validate a human token's signed selection against the grant ledger. */
export async function validateHumanMcpSelection(
	payload: JWTPayload,
	env: CloudflareEnv,
	config: HumanMcpSelectionConfig,
): Promise<MultiOrgMcpSelection | null> {
	const result = await resolveHumanMcpSelection(payload, env, config);
	return result.ok ? result.selection : null;
}

/** {@link validateHumanMcpSelection} with the denial reason kept. */
export async function resolveHumanMcpSelection(
	payload: JWTPayload,
	env: CloudflareEnv,
	config: HumanMcpSelectionConfig,
): Promise<HumanMcpSelectionResult> {
	const invalid = (reason: string): HumanMcpSelectionResult => ({
		ok: false,
		unavailable: false,
		reason,
	});
	const exactAudience = hasResourceAudience(payload, config.audience);
	const selected = payload.tedixSelectedOrganizations;
	const revision = payload.tedixConsentRevision;
	// A re-sign-in whose scopes the existing provider consent already covers
	// skips the consent screen, so the token carries neither Tedix claim. The
	// API then judges it against the person's newest live grant for this client.
	const inherit = selected === undefined && revision === undefined;
	if (
		!exactAudience ||
		payload.token_type !== "access_token" ||
		typeof payload.sub !== "string" ||
		!payload.sub ||
		typeof payload.dci !== "string" ||
		!payload.dci ||
		typeof payload.azp !== "string" ||
		!payload.azp ||
		(inherit && !config.accessTokenDigest) ||
		(!inherit &&
			(typeof revision !== "string" ||
				!revision ||
				!Array.isArray(selected) ||
				selected.length < 1 ||
				selected.length > 10 ||
				selected.some(
					(id) => typeof id !== "string" || !id || id.length > 256,
				) ||
				new Set(selected).size !== selected.length))
	) {
		return invalid("token_claims_invalid");
	}
	const scopes = extractJwtScopes(payload).filter(
		(scope) => !["openid", "offline_access"].includes(scope),
	);
	if (scopes.length === 0) return invalid("scope_missing");
	const singleOrganizationMismatch = (tenantIds: readonly unknown[]) =>
		!config.multiOrganization &&
		(tenantIds.length !== 1 ||
			payload.dct !== tenantIds[0] ||
			(config.tenantId !== undefined &&
				config.tenantId !== "" &&
				tenantIds[0] !== config.tenantId));
	if (!inherit && singleOrganizationMismatch(selected as unknown[]))
		return invalid("token_claims_invalid");
	const input = {
		descopeUserId: payload.sub,
		...(inherit
			? {
					inheritExistingGrant: true as const,
					accessTokenDigest: config.accessTokenDigest,
				}
			: {
					selectedTenantIds: selected as string[],
					consentRevision: revision as string,
				}),
		mcpServerId: config.mcpServerId,
		clientId: payload.azp,
		consentId: payload.dci,
		tokenScopes: scopes,
		supportsConsentScopeCeiling: true as const,
		...(config.multiOrganization &&
		config.targetOrganization &&
		config.targetOrganization !== "auto" &&
		config.targetOrganization.length <= 256
			? { targetOrganization: config.targetOrganization }
			: {}),
	};
	return checkHumanMcpGrant(
		env,
		input,
		config,
		[
			config.audience,
			config.multiOrganization === true,
			config.tenantId,
			payload.iss,
			payload.dct,
		],
		{ inherit, revision, selected, scopes, singleOrganizationMismatch },
	);
}
