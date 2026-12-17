import type { OpenApiImportInput } from "@tedix/api-contract/schemas/catalog-openapi";
import type { ToolJsonSchema } from "@tedix/api-contract/schemas/tools";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { titleFromName } from "./openapi-operations";
import {
	type JsonObject,
	composedBranches,
	schemaTypeIncludes,
	withoutUndefined,
} from "./openapi-schema-normalize";
import type { ResolvedOpenApiImportInput } from "./openapi-sync-config";

const DEFAULT_TABLE_COLUMN_LIMIT = 7;
type OpenApiWidgetDefaults = NonNullable<OpenApiImportInput["widgetDefaults"]>;

function firstArrayProjection(
	schema: ToolJsonSchema | null | undefined,
): { key: string; dataPath: string; itemSchema: JsonObject } | null {
	if (isRecord(schema) && schemaTypeIncludes(schema, "array")) {
		const itemSchema = isRecord(schema.items) ? schema.items : null;
		if (!itemSchema) return null;
		return { key: "data", dataPath: "/", itemSchema };
	}

	const properties = isRecord(schema?.properties) ? schema.properties : null;
	if (!properties) return null;

	for (const [key, property] of Object.entries(properties)) {
		if (!isRecord(property)) continue;
		if (!schemaTypeIncludes(property, "array")) continue;
		const itemSchema = isRecord(property.items) ? property.items : null;
		if (!itemSchema) continue;
		return { key, dataPath: `/${key}`, itemSchema };
	}

	return null;
}

function scalarColumnFormat(
	field: string,
	schema: JsonObject,
): "text" | "number" | "date" | "badge" {
	const format = typeof schema.format === "string" ? schema.format : "";
	const normalized = field.toLowerCase();
	if (normalized === "status" || normalized.endsWith("status")) return "badge";
	if (
		format === "date" ||
		format === "date-time" ||
		/_at$/i.test(field) ||
		/[a-z]At$/.test(field) ||
		normalized.endsWith("date") ||
		normalized.endsWith("time")
	) {
		return "date";
	}
	if (
		schemaTypeIncludes(schema, "integer") ||
		schemaTypeIncludes(schema, "number")
	) {
		return "number";
	}
	return "text";
}

function columnPriority(field: string): number {
	const normalized = field.toLowerCase();
	const priorities = [
		"id",
		"name",
		"title",
		"status",
		"state",
		"type",
		"market",
		"createdat",
		"created_at",
		"updatedat",
		"updated_at",
	];
	const index = priorities.indexOf(normalized);
	return index === -1 ? priorities.length : index;
}

function isScalarSchema(schema: JsonObject): boolean {
	if (composedBranches(schema).some((branch) => isScalarSchema(branch))) {
		return true;
	}
	return ["string", "number", "integer", "boolean"].some((type) =>
		schemaTypeIncludes(schema, type),
	);
}

function objectProperties(schema: JsonObject): Record<string, unknown> {
	const properties = isRecord(schema.properties) ? schema.properties : {};
	const merged = { ...properties };

	for (const branch of composedBranches(schema)) {
		Object.assign(merged, objectProperties(branch));
	}

	return merged;
}

function defaultTableColumns(
	itemSchema: JsonObject,
	limit = DEFAULT_TABLE_COLUMN_LIMIT,
): JsonObject[] {
	const properties = objectProperties(itemSchema);
	return Object.entries(properties)
		.filter(([, schema]) => isRecord(schema) && isScalarSchema(schema))
		.sort(([left], [right]) => columnPriority(left) - columnPriority(right))
		.slice(0, limit)
		.map(([field, schema]) => ({
			field,
			header: titleFromName(field),
			format: scalarColumnFormat(field, schema as JsonObject),
			sortable: true,
		}));
}

function normalizeWidgetDataPath(
	path: string | undefined,
	fallbackKey: string,
): string {
	if (!path) return `/${fallbackKey}`;
	if (path === "/") return "/";
	return path.startsWith("/") ? path : `/${path}`;
}

function widgetColumns(
	itemSchema: JsonObject,
	defaults: OpenApiWidgetDefaults | undefined,
): JsonObject[] {
	if (defaults?.columns?.length) {
		return defaults.columns.map(
			(column) =>
				withoutUndefined({
					field: column.field,
					header: column.header ?? titleFromName(column.field),
					format: column.format ?? "text",
					align: column.align,
					sortable: column.sortable ?? true,
					width: column.width,
				}) as JsonObject,
		);
	}

	return defaultTableColumns(
		itemSchema,
		defaults?.columnLimit ?? DEFAULT_TABLE_COLUMN_LIMIT,
	);
}

export function defaultOpenApiWidgetForOutput(
	toolId: string,
	outputSchema: ToolJsonSchema | null | undefined,
	defaults?: OpenApiWidgetDefaults,
): { widgetKey: "render"; config: JsonObject } | null {
	if (defaults?.enabled === false) return null;

	const arrayProjection = firstArrayProjection(outputSchema);
	if (!arrayProjection) return null;

	const columns = widgetColumns(arrayProjection.itemSchema, defaults);
	if (columns.length === 0) return null;

	const dataPath = normalizeWidgetDataPath(
		defaults?.dataPath,
		arrayProjection.dataPath === "/" ? "" : arrayProjection.key,
	);
	const showTitle = defaults?.showTitle !== false;
	const title =
		defaults?.title ??
		titleFromName(
			dataPath === "/"
				? arrayProjection.key
				: (dataPath.split("/").at(-1) ?? arrayProjection.key),
		);
	const layoutSpec = {
		root: "shell",
		elements: {
			shell: {
				type: "Stack",
				props: { gap: 4 },
				children: showTitle ? ["title", "table"] : ["table"],
			},
			...(showTitle
				? {
						title: {
							type: "Text",
							props: {
								text: title,
								variant: "default",
							},
							children: [],
						},
					}
				: {}),
			table: {
				type: "DataTable",
				props: {
					columns,
					compact: defaults?.compact ?? true,
					data: { $state: dataPath },
					pageSize: defaults?.pageSize ?? 10,
					striped: defaults?.striped ?? true,
				},
				children: [],
			},
		},
	};

	return {
		widgetKey: "render",
		config: {
			layoutId: defaults?.layoutId ?? `${toolId}:${arrayProjection.key}`,
			layoutSpec,
		},
	};
}

export function widgetDefaultsForTool(
	input: ResolvedOpenApiImportInput,
	toolId: string,
	operationId: string | null,
): OpenApiWidgetDefaults | undefined {
	return (
		input.widgetOverrides?.[toolId] ??
		(operationId ? input.widgetOverrides?.[operationId] : undefined) ??
		input.widgetDefaults
	);
}
