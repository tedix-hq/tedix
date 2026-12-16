function parseMetadata(metadata: unknown): Record<string, unknown> | null {
	if (typeof metadata === "string") {
		try {
			const parsed = JSON.parse(metadata);
			return parsed && typeof parsed === "object" && !Array.isArray(parsed)
				? (parsed as Record<string, unknown>)
				: null;
		} catch {
			return null;
		}
	}
	return metadata && typeof metadata === "object" && !Array.isArray(metadata)
		? (metadata as Record<string, unknown>)
		: null;
}

export function readAutoSyncPolicy(metadata: unknown): {
	autoSync: boolean;
	connectionProviderId?: string;
	connectionScope: "tenant" | "user";
} {
	const parsed = parseMetadata(metadata);
	const mcpConfig =
		parsed?.mcpConfig && typeof parsed.mcpConfig === "object"
			? (parsed.mcpConfig as Record<string, unknown>)
			: null;

	return {
		autoSync: mcpConfig?.autoSync !== false,
		connectionProviderId:
			typeof mcpConfig?.connectionProviderId === "string"
				? mcpConfig.connectionProviderId
				: undefined,
		connectionScope: mcpConfig?.connectionScope === "user" ? "user" : "tenant",
	};
}

export function isAutoSyncableDrift(driftType: string): boolean {
	return (
		driftType === "schema_changed" ||
		driftType === "description_changed" ||
		driftType === "metadata_changed" ||
		driftType === "new_upstream" ||
		driftType === "removed_upstream"
	);
}
