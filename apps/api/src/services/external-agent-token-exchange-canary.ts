/**
 * Canary switch for external-agent session token exchange.
 *
 * A session either gets an internal RFC 8693 bearer signed for one MCP
 * resource (`exchange`), or a per-session provider client issued under the
 * issuance lease and reuse selector (`leased`). The API Worker variable
 * `EXTERNAL_AGENT_TOKEN_EXCHANGE` picks one:
 *
 * - unset, empty or `on`: every session exchanges (the deployed default).
 * - `off`: every session uses the leased provider path.
 * - a comma-separated cohort of `organizationId` or
 *   `organizationId/principalId` entries: only that cohort exchanges; every
 *   other session uses the leased provider path.
 *
 * Any other value is read as a cohort, so a mistyped value falls back to the
 * leased path rather than widening the exchange.
 */
export type ExternalAgentIssuancePath = "exchange" | "leased";

export function resolveExternalAgentIssuancePath(
	env: CloudflareEnv,
	organizationId: string,
	principalId: string,
): ExternalAgentIssuancePath {
	const raw = (
		env as CloudflareEnv & { EXTERNAL_AGENT_TOKEN_EXCHANGE?: string }
	).EXTERNAL_AGENT_TOKEN_EXCHANGE?.trim();
	if (!raw || raw === "on") return "exchange";
	if (raw === "off") return "leased";
	const cohort = new Set(
		raw
			.split(",")
			.map((entry) => entry.trim())
			.filter(Boolean),
	);
	return cohort.has(organizationId) ||
		cohort.has(`${organizationId}/${principalId}`)
		? "exchange"
		: "leased";
}
