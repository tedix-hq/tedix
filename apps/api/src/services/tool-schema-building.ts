import type { ResolvedContractEndpoint } from "@tedix/api-contract/utils/contract-routers";
import {
	zodToStructuredOutputJsonSchema,
	zodToToolInputJsonSchema,
} from "@tedix/api-contract/utils/tool-json-schema";
import type { AppTool } from "@tedix/db/schema";

export function hasObjectProperty(schema: unknown, property: string): boolean {
	if (!schema || typeof schema !== "object") return false;
	const properties = (schema as Record<string, unknown>).properties;
	return (
		!!properties &&
		typeof properties === "object" &&
		!Array.isArray(properties) &&
		Object.hasOwn(properties, property)
	);
}

export interface ProjectedSchemas {
	inputSchema: AppTool["inputSchema"];
	outputSchema: AppTool["outputSchema"];
}

export function projectSchemas(
	endpoint: ResolvedContractEndpoint,
): ProjectedSchemas {
	return {
		inputSchema: zodToToolInputJsonSchema(
			endpoint.inputSchema,
		) as AppTool["inputSchema"],
		outputSchema: endpoint.outputSchema
			? (zodToStructuredOutputJsonSchema(
					endpoint.outputSchema,
				) as AppTool["outputSchema"])
			: null,
	};
}
