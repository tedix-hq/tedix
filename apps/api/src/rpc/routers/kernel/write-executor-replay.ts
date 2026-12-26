import type { CodeModeCatalogTool } from "./write-codemode";

/**
 * The stored tool on the replay gateway: its exact name, or, for a tool the
 * request reached through a mount (`<mount>_<source>__<tool>`), the one
 * mounted tool whose source-qualified name ends the stored one.
 */
export function resolveReplayTool<T extends { name: string }>(
	tools: readonly T[],
	storedToolId: string,
): T | undefined {
	const exact = tools.find((tool) => tool.name === storedToolId);
	if (exact) return exact;
	const matches = tools.filter(
		(tool) =>
			tool.name.includes("__") && storedToolId.endsWith(`_${tool.name}`),
	);
	return matches.length === 1 ? matches[0] : undefined;
}

/** The tool's own name behind every mount prefix: `a_b__tool` → `tool`. */
export function replayToolBaseName(storedToolId: string): string {
	const index = storedToolId.lastIndexOf("__");
	return index === -1 ? storedToolId : storedToolId.slice(index + 2);
}

/**
 * The one catalog entry whose gateway wire name is the stored tool, directly
 * or by source-qualified suffix (see {@link resolveReplayTool}). The Code Mode
 * namespace is not consulted because it varies across mounts. For connected
 * MCP tools whose mount names differ, require one provider-and-tool match;
 * the gateway still checks the approved target and arguments before dispatch.
 */
export function resolveReplayCatalogEntry<
	T extends Pick<CodeModeCatalogTool, "wire" | "_meta">,
>(
	entries: readonly T[],
	storedToolId: string,
	target?: Record<string, unknown>,
): T | undefined {
	const bound = entries.flatMap((entry) =>
		entry.wire ? [{ name: entry.wire.name, entry }] : [],
	);
	const exact = resolveReplayTool(bound, storedToolId)?.entry;
	if (
		!exact &&
		target?.transport === "rpc" &&
		typeof target.endpoint === "string"
	) {
		const matches = entries.filter(
			(entry) => entry.wire?.endpoint === target.endpoint,
		);
		return matches.length === 1 ? matches[0] : undefined;
	}
	if (
		exact ||
		target?.transport !== "mcp" ||
		typeof target.mcpToolName !== "string" ||
		target.mcpToolName !== replayToolBaseName(storedToolId)
	)
		return exact;
	if (
		target.providerId == null &&
		typeof target.mcpServerUrl === "string" &&
		typeof target.dispatchHash === "string" &&
		target.dispatchHash.length > 0
	) {
		const matching = bound.filter(
			({ name, entry }) =>
				replayToolBaseName(name) === target.mcpToolName &&
				entry.wire?.dispatchHash === target.dispatchHash,
		);
		return matching.length === 1 ? matching[0]?.entry : undefined;
	}
	if (typeof target.providerId !== "string") return undefined;
	const matches = entries.filter((entry) => {
		const metadata = entry._meta?.["com.tedix/connectedTool"];
		return (
			entry.wire &&
			replayToolBaseName(entry.wire.name) === target.mcpToolName &&
			metadata &&
			typeof metadata === "object" &&
			"providerId" in metadata &&
			"toolName" in metadata &&
			metadata.providerId === target.providerId &&
			metadata.toolName === target.mcpToolName
		);
	});
	return matches.length === 1 ? matches[0] : undefined;
}
