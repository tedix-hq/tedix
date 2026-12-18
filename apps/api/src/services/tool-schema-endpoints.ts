import type { ToolSchemaSyncInput } from "@tedix/api-contract/contracts/tool-schema-sync";
import { CONTRACT_MCP_ROUTES } from "@tedix/api-contract/generated/contract-mcp-routes";
import {
	listContractEndpoints,
	type ResolvedContractEndpoint,
} from "@tedix/api-contract/utils/contract-routers";
import { EXTERNAL_AGENT_MCP_ENDPOINTS } from "./tool-schema-overrides";

export const RETIRED_PROJECTION_ENDPOINTS = [...CONTRACT_MCP_ROUTES]
	.filter(([, mcp]) => mcp.retired)
	.map(([endpoint]) => endpoint);

/**
 * A route marked `mcp.hidden` in its contract never materializes as an MCP
 * tool; it stays registered for contract/router parity.
 */
function isProjectableEndpoint(endpoint: ResolvedContractEndpoint): boolean {
	return !endpoint.route?.mcp?.hidden && !endpoint.route?.mcp?.retired;
}

export function endpointPathOf(endpoint: ResolvedContractEndpoint): string {
	return `${endpoint.router}/${endpoint.procPath}`;
}

/**
 * Codepoint ordering, deliberately not `localeCompare`. Batch boundaries are
 * derived from this order, so it has to produce the same slices on every
 * runtime and every ICU data set — a locale-sensitive comparator would let two
 * invocations disagree about which endpoints belong to batch N.
 */
export function compareEndpointPath(
	left: ResolvedContractEndpoint,
	right: ResolvedContractEndpoint,
): number {
	const a = endpointPathOf(left);
	const b = endpointPathOf(right);
	return a < b ? -1 : a > b ? 1 : 0;
}

export function projectionCandidates(
	options: ToolSchemaSyncInput,
): ResolvedContractEndpoint[] {
	if (options.router || options.endpoints?.length) {
		const candidates = listContractEndpoints({
			router: options.router,
			endpoints: options.endpoints,
			includeInternal: options.includeInternal !== false,
		});
		if (candidates.length === 0) {
			throw new Error(
				`Explicit tool projection resolved no contract endpoints${
					options.router ? ` for router "${options.router}"` : ""
				}`,
			);
		}
		return candidates.filter(
			(endpoint) =>
				isProjectableEndpoint(endpoint) &&
				(endpoint.router !== "externalAgentIdentity" ||
					EXTERNAL_AGENT_MCP_ENDPOINTS.has(
						`${endpoint.router}/${endpoint.procPath}`,
					)),
		);
	}

	// Tedix admin projection is default-include: every oRPC procedure is MCP
	// eligible unless a caller explicitly scopes the projection.
	return listContractEndpoints({
		includeInternal: options.includeInternal !== false,
	}).filter(
		(endpoint) =>
			isProjectableEndpoint(endpoint) &&
			(endpoint.router !== "externalAgentIdentity" ||
				EXTERNAL_AGENT_MCP_ENDPOINTS.has(
					`${endpoint.router}/${endpoint.procPath}`,
				)),
	);
}
