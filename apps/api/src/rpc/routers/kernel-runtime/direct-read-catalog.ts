import type { HomeReadOnlyApp } from "@tedix/api-contract/schemas/kernel-runtime";
import { asRecord } from "@tedix/api-contract/utils/is-record";
import { getConnectionProviderById } from "@tedix/db/queries/connection-providers";
import type { BoundedMcpList } from "@tedix/mcp-shared/bounded-list";
import { resolveConnectionAvailability } from "../../../services/connection-availability";
import type { McpTool } from "./direct-read-mcp";

export function storedReadOnly(annotations: unknown): boolean {
	return asRecord(annotations)?.readOnlyHint === true;
}

export type DirectReadConnectionRequirement = {
	providerId: string;
	tokenScope: "tenant" | "user" | "either";
	scopes: string[];
};

/** Mirrors the aggregate MCP host's connection override: a tool must already
 * declare connection auth; the organization app may then replace its provider,
 * scope, and scope labels. */
export function directReadConnectionRequirement(input: {
	appMetadata: unknown;
	toolConfig: unknown;
}): DirectReadConnectionRequirement | null {
	const config = asRecord(input.toolConfig);
	const auth = asRecord(config?.auth);
	if (auth?.type !== "connection") return null;
	const metadata = asRecord(input.appMetadata);
	const mcpConfig = asRecord(metadata?.mcpConfig);
	const providerId = (
		typeof mcpConfig?.connectionProviderId === "string"
			? mcpConfig.connectionProviderId
			: typeof auth.connectionId === "string"
				? auth.connectionId
				: ""
	).trim();
	if (!providerId) return null;
	const rawScope =
		mcpConfig?.connectionScope ?? auth.credentialScope ?? auth.scope;
	const tokenScope =
		rawScope === "user" ? "user" : rawScope === "hybrid" ? "either" : "tenant";
	const rawScopes =
		Array.isArray(mcpConfig?.connectionScopes) &&
		mcpConfig.connectionScopes.length > 0
			? mcpConfig.connectionScopes
			: auth.scopes;
	const scopes = Array.isArray(rawScopes)
		? rawScopes.filter((value): value is string => typeof value === "string")
		: [];
	return { providerId, tokenScope, scopes };
}

export type ToolConnectionState = Pick<
	HomeReadOnlyApp["tools"][number],
	"connectionState" | "connectionReason" | "connectProviderId"
>;

export async function resolveDirectReadConnectionState(input: {
	context: {
		db: Parameters<typeof resolveConnectionAvailability>[0]["db"];
		env: CloudflareEnv;
	};
	organizationId: string;
	actingUserId: string | null;
	requirement: DirectReadConnectionRequirement | null;
}): Promise<ToolConnectionState> {
	if (!input.requirement) {
		return {
			connectionState: "connected",
			connectionReason: null,
			connectProviderId: null,
		};
	}
	const [availability, provider] = await Promise.all([
		resolveConnectionAvailability({
			db: input.context.db,
			env: input.context.env,
			organizationId: input.organizationId,
			ownerUserId: input.actingUserId,
			...input.requirement,
		}),
		getConnectionProviderById(input.context.db, input.requirement.providerId),
	]);
	return {
		connectionState: availability.connected
			? "connected"
			: availability.cause === "no_token"
				? "connection_required"
				: "unavailable",
		connectionReason: availability.connected ? null : availability.reason,
		connectProviderId:
			availability.cause === "no_token"
				? (provider?.descopeAppId ?? null)
				: null,
	};
}

export function appConnectionState(
	tools: HomeReadOnlyApp["tools"],
): HomeReadOnlyApp["connectionState"] {
	if (tools.some((tool) => tool.connectionState === "connected"))
		return "connected";
	if (tools.some((tool) => tool.connectionState === "connection_required"))
		return "connection_required";
	return "unavailable";
}

/**
 * Reconcile stored read-only tools against the live catalog.
 *
 * `live.truncated` is load-bearing: a tool missing from a catalog that was cut
 * short by the pagination bound has NOT been shown to be missing or writeable,
 * so it is reported as unverified rather than as a catalog that declines to
 * declare it read-only. The distinction is the difference between an honest
 * "we could not check" and a false accusation against the provider.
 */
export function reconcileLiveReadOnlyTools(
	tools: HomeReadOnlyApp["tools"],
	live: BoundedMcpList<McpTool> | null,
): HomeReadOnlyApp["tools"] {
	const liveReadOnlyNames = new Set(
		(live?.items ?? [])
			.filter((tool) => tool.annotations?.readOnlyHint === true)
			.map((tool) => tool.name)
			.filter((name): name is string => typeof name === "string"),
	);
	const liveNames = new Set((live?.items ?? []).map((tool) => tool.name));
	const reason = (name: string) =>
		!live
			? "The live MCP tool catalog could not be verified."
			: live.truncated
				? "The live MCP tool catalog was too large to verify completely."
				: liveNames.has(name)
					? "The live MCP catalog does not declare this tool read-only."
					: "The app does not offer this tool for direct reads.";
	return tools.map((tool) =>
		tool.connectionState !== "connected" || liveReadOnlyNames.has(tool.name)
			? tool
			: {
					...tool,
					connectionState: "unavailable" as const,
					connectionReason: reason(tool.name),
					connectProviderId: null,
				},
	);
}
