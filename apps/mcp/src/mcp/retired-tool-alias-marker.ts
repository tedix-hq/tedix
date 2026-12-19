export const RETIRED_ALIAS_OF = "_retiredAliasOf";

/** The current tool id a hidden alias row stands for. */
export function retiredAliasOf(tool: {
	config?: Record<string, unknown> | null;
}): string | undefined {
	const current = tool.config?.[RETIRED_ALIAS_OF];
	return typeof current === "string" ? current : undefined;
}
