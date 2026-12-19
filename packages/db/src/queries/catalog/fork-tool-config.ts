import type { appTools } from "../../schema/tools";

type ToolConfig = (typeof appTools.$inferSelect)["config"];
type ToolWithConfig = Pick<typeof appTools.$inferSelect, "config">;

const UNSAFE_PATH_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);

/**
 * Split a caller-supplied dot-notation path, refusing prototype-reaching
 * segments so preserved config can never read from or write to a prototype.
 */
function safePathParts(path: string): string[] | null {
	const parts = path.split(".");
	return parts.some((part) => UNSAFE_PATH_SEGMENTS.has(part)) ? null : parts;
}

function getNestedValue(obj: unknown, path: string): unknown {
	const parts = safePathParts(path);
	if (!parts) return undefined;
	let current: unknown = obj;
	for (let i = 0; i < parts.length; i++) {
		if (current == null || typeof current !== "object") return undefined;
		const part = parts[i] as string;
		current = (current as Record<string, unknown>)[part];
	}
	return current;
}

function setNestedValue(
	obj: Record<string, unknown>,
	path: string,
	value: unknown,
): void {
	const parts = safePathParts(path);
	if (!parts) return;
	let current: Record<string, unknown> = obj;
	for (let i = 0; i < parts.length - 1; i++) {
		const part = parts[i] as string;
		if (current[part] == null || typeof current[part] !== "object") {
			current[part] = {};
		}
		current = current[part] as Record<string, unknown>;
	}
	const lastPart = parts[parts.length - 1] as string;
	current[lastPart] = value;
}

export function getForkAuthScopes(
	targetTools: readonly ToolWithConfig[],
): unknown {
	for (const tool of targetTools) {
		const config = tool.config as Record<string, unknown> | null;
		const auth = config?.auth as Record<string, unknown> | undefined;
		if (auth?.scopes !== undefined) return auth.scopes;
	}
	return undefined;
}

export function buildForkToolConfig(
	sourceConfig: ToolConfig,
	targetTools: readonly ToolWithConfig[],
	defaultTargetAuthScopes: unknown,
	preserveFields: readonly string[] = [],
): typeof appTools.$inferInsert.config {
	const config = { ...sourceConfig };
	if (defaultTargetAuthScopes !== undefined) {
		setNestedValue(config, "auth.scopes", defaultTargetAuthScopes);
	}

	for (const field of preserveFields) {
		// Keep the first defined value for this field on an existing target tool.
		for (const tool of targetTools) {
			const value = getNestedValue(tool.config, field);
			if (value !== undefined) {
				setNestedValue(config, field, value);
				break;
			}
		}
	}

	return config as typeof appTools.$inferInsert.config;
}
