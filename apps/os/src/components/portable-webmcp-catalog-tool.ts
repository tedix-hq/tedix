import type { osApi } from "@/lib/api";

type EligibleTool = Awaited<
	ReturnType<typeof osApi.tedis.listPortableWebMcpConfigurations>
>[number]["eligibleTools"][number];

function portableInputSchema(inputSchema: Record<string, unknown>) {
	const rawProperties =
		inputSchema.properties &&
		typeof inputSchema.properties === "object" &&
		!Array.isArray(inputSchema.properties)
			? (inputSchema.properties as Record<string, unknown>)
			: {};
	const properties = Object.fromEntries(
		Object.entries(rawProperties).flatMap(([key, raw]) => {
			if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
			const field = raw as Record<string, unknown>;
			if (
				!["string", "number", "integer", "boolean"].includes(String(field.type))
			)
				return [];
			return [
				[
					key,
					{
						type: field.type as "string" | "number" | "integer" | "boolean",
						...(typeof field.description === "string"
							? { description: field.description }
							: {}),
					},
				],
			];
		}),
	);
	const required = Array.isArray(inputSchema.required)
		? inputSchema.required.filter(
				(value): value is string =>
					typeof value === "string" && Object.hasOwn(properties, value),
			)
		: [];
	return {
		type: "object" as const,
		properties,
		...(required.length > 0 ? { required } : {}),
		additionalProperties: false as const,
	};
}

export function buildPortableCatalogTool(
	tool: EligibleTool,
	action?: {
		prepareCallable: string;
		convergeCallable: string;
		confirmationTitle: string;
		confirmationLabel: string;
	},
) {
	return {
		callable: tool.callable,
		name: tool.toolId,
		description: tool.description ?? tool.title ?? tool.toolId,
		inputSchema: portableInputSchema(tool.inputSchema),
		...(action ? { action } : {}),
		annotations: {
			readOnlyHint: tool.writeCapability === "read",
			untrustedContentHint: true,
		},
	};
}
