/**
 * Fields that durably change what a tedi is allowed to do. Only a caller
 * whose `authType` proves a human or an operator-issued API key may write
 * them. `requireTediAccess` does not enforce this capability boundary.
 *
 * - `mcpCapabilityProfile`, `toolPolicy`: the MCP scope tier and the
 *   approve-vs-allow policy for bash/browser/github/deploy.
 * - `repoConfig`: a non-empty `repoUrl` makes a tedi `embodied`
 *   (`kernel/tedi-availability.ts`), which changes delegation dispatch and
 *   names the repository a coding tedi writes to.
 * - `budgets`, `runtimeProfileId`, `runtimeOverrides`: model and spend tier.
 */
export const AGENT_UNREACHABLE_CAPABILITY_FIELDS = [
	"mcpCapabilityProfile",
	"toolPolicy",
	"repoConfig",
	"budgets",
	"runtimeProfileId",
	// `agents.defaults.model.primary` pins the model directly.
	"runtimeOverrides",
] as const;

/** `authType` values that cannot be an LLM's own in-turn tool selection. */
const CAPABILITY_MUTATION_TRUSTED_AUTH_TYPES = new Set(["user", "apikey"]);

/**
 * Return the capability fields this caller cannot update. Unknown identities
 * fail closed, regardless of the caller's granted scopes.
 */
export function agentUnreachableCapabilityFieldsTouched(
	authType: string | undefined,
	data: Record<string, unknown>,
): string[] {
	if (authType && CAPABILITY_MUTATION_TRUSTED_AUTH_TYPES.has(authType)) {
		return [];
	}
	return AGENT_UNREACHABLE_CAPABILITY_FIELDS.filter(
		(field) => data[field] !== undefined,
	);
}
