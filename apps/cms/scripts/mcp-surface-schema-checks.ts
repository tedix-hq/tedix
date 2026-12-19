import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { SiteBuilderTool } from "./mcp-surface-tools";

export type StoredToolSchema = {
	input_schema?: string | null;
	output_schema?: string | null;
	surface?: "base_app" | "catalog";
	tool_name?: string;
};

export type SchemaIssueRow = {
	issue?: string;
	surface?: "base_app" | "catalog";
	tool_name?: string;
};

export function previewOutputSchemaIsStale(
	column: "mt.output_schema" | "t.output_schema",
) {
	return `COALESCE(json_extract(${column}, '$.properties.status.type'), '') != 'string'
    OR json_type(${column}, '$.properties.previewUrlMode') IS NULL
    OR COALESCE(json_extract(${column}, '$.properties.previewUrlEphemeral.type'), '') != 'boolean'`;
}

export function operatorSchemaIssuesSql(contentOperatorTools: string) {
	return `
WITH cms_tool_schemas AS (
  SELECT 'catalog' AS surface, mt.tool_name AS tool_name, mt.input_schema, mt.output_schema
  FROM app_catalog_mcp_tools mt
  WHERE mt.catalog_app_id = (SELECT id FROM app_catalog WHERE slug='cms')
    AND mt.removed_at IS NULL
    AND mt.tool_name IN (${contentOperatorTools})
  UNION ALL
  SELECT 'base_app' AS surface, t.tool_id AS tool_name, t.input_schema, t.output_schema
  FROM app_tools t
  JOIN apps a ON a.id = t.app_id
  WHERE a.slug = 'cms'
    AND t.tool_id IN (${contentOperatorTools})
)
SELECT surface, tool_name, issue
FROM (
  SELECT surface,
         tool_name,
         CASE
           WHEN tool_name = 'content_list'
            AND (
              json_type(input_schema, '$.properties.authorId') IS NULL
              OR json_type(input_schema, '$.properties.dateField') IS NULL
              OR json_type(input_schema, '$.properties.dateFrom') IS NULL
              OR json_type(input_schema, '$.properties.dateTo') IS NULL
            )
            THEN 'content_list_filter_inputs'
           WHEN tool_name = 'list_content_byline_entries'
            AND (
              json_type(input_schema, '$.properties.bylineId') IS NULL
              OR json_type(input_schema, '$.properties.bylineIds') IS NULL
              OR json_type(input_schema, '$.properties.scanLimit') IS NULL
              OR json_type(output_schema, '$.properties.items') IS NULL
            )
            THEN 'list_content_byline_entries_shape'
           WHEN tool_name = 'get_site_overview'
            AND (
              json_type(input_schema, '$.properties.locale') IS NULL
              OR json_type(input_schema, '$.properties.includeRecentContent') IS NULL
              OR json_type(input_schema, '$.properties.maxFieldsPerCollection') IS NULL
              OR json_type(output_schema, '$.properties.collections') IS NULL
              OR json_type(output_schema, '$.properties.databaseRuntime') IS NULL
              OR json_type(output_schema, '$.properties.operatorHints') IS NULL
            )
            THEN 'get_site_overview_shape'
           WHEN tool_name = 'content_schedule'
            AND (
              json_type(input_schema, '$.properties.locale') IS NULL
              OR json_type(input_schema, '$.properties.scheduledAt') IS NULL
            )
            THEN 'content_schedule_inputs'
           WHEN tool_name = 'content_unschedule'
            AND json_type(input_schema, '$.properties.locale') IS NULL
            THEN 'content_unschedule_locale_input'
           WHEN tool_name = 'list_content_authors'
            AND (
              json_type(input_schema, '$.properties.collection') IS NULL
              OR json_type(output_schema, '$.properties.items') IS NULL
            )
            THEN 'list_content_authors_shape'
         END AS issue
  FROM cms_tool_schemas
)
WHERE issue IS NOT NULL
ORDER BY surface, tool_name, issue;
`;
}

export const themeArtifactSchemaIssuesSql = `
WITH cms_tool_schemas AS (
  SELECT 'catalog' AS surface, mt.tool_name AS tool_name, mt.input_schema, mt.output_schema
  FROM app_catalog_mcp_tools mt
  WHERE mt.catalog_app_id = (SELECT id FROM app_catalog WHERE slug='cms')
    AND mt.removed_at IS NULL
    AND mt.tool_name IN ('provision_theme_artifact_repo', 'theme_artifact_seed_status', 'theme_artifact_seed_cancel')
  UNION ALL
  SELECT 'base_app' AS surface, t.tool_id AS tool_name, t.input_schema, t.output_schema
  FROM app_tools t
  JOIN apps a ON a.id = t.app_id
  WHERE a.slug = 'cms'
    AND t.tool_id IN ('provision_theme_artifact_repo', 'theme_artifact_seed_status', 'theme_artifact_seed_cancel')
)
SELECT surface, tool_name, issue
FROM (
  SELECT surface,
         tool_name,
         CASE
           WHEN tool_name = 'provision_theme_artifact_repo'
            AND (json_type(input_schema, '$.properties.seedFromSandbox') IS NULL
             OR json_type(input_schema, '$.properties.forceSeed') IS NULL
             OR json_type(output_schema, '$.properties.seedJob') IS NULL
             OR json_type(output_schema, '$.properties.seedJob.properties.jobId') IS NULL
             OR json_type(output_schema, '$.properties.seedJob.properties.status') IS NULL)
           THEN 'theme_artifact_seed_launch_shape'
           WHEN tool_name = 'theme_artifact_seed_status'
            AND (json_type(input_schema, '$.properties.jobId') IS NULL
             OR json_type(output_schema, '$.properties.status') IS NULL
             OR json_type(output_schema, '$.properties.seed') IS NULL
             OR json_type(output_schema, '$.properties.stdoutTail') IS NULL
             OR json_type(output_schema, '$.properties.stderrTail') IS NULL)
           THEN 'theme_artifact_seed_status_shape'
           WHEN tool_name = 'theme_artifact_seed_cancel'
            AND (json_type(input_schema, '$.properties.jobId') IS NULL
             OR json_type(output_schema, '$.properties.status') IS NULL
             OR json_type(output_schema, '$.properties.cancelled') IS NULL
             OR json_type(output_schema, '$.properties.previousStatus') IS NULL)
           THEN 'theme_artifact_seed_shape'
         END AS issue
  FROM cms_tool_schemas
)
WHERE issue IS NOT NULL
ORDER BY surface, tool_name, issue;
`;

function canonicalJson(value: unknown): unknown {
	if (Array.isArray(value)) return value.map((item) => canonicalJson(item));
	if (!isRecord(value)) return value;
	return Object.fromEntries(
		Object.keys(value)
			.sort()
			.map((key) => [key, canonicalJson(value[key])]),
	);
}

function canonicalSchemaString(schema: unknown): string | null {
	if (!isRecord(schema)) return null;
	return JSON.stringify(canonicalJson(schema));
}

export function findSchemaDrift(
	rows: StoredToolSchema[],
	liveToolsByName: ReadonlyMap<string, SiteBuilderTool> | undefined,
) {
	const staleCatalogInputSchemaTools = new Set<string>();
	const staleCatalogOutputSchemaToolsFromLive = new Set<string>();
	const staleInputSchemaAppTools = new Set<string>();
	const staleOutputSchemaAppToolsFromLive = new Set<string>();
	if (liveToolsByName) {
		for (const row of rows) {
			const surface = row.surface === "base_app" ? "base_app" : "catalog";
			const toolName = String(row.tool_name);
			const liveTool = liveToolsByName.get(toolName);
			const liveInputSchema = canonicalSchemaString(liveTool?.inputSchema);
			const liveOutputSchema = canonicalSchemaString(liveTool?.outputSchema);
			const storedInputSchema = row.input_schema
				? canonicalSchemaString(JSON.parse(row.input_schema))
				: null;
			const storedOutputSchema = row.output_schema
				? canonicalSchemaString(JSON.parse(row.output_schema))
				: null;
			if (liveInputSchema && storedInputSchema !== liveInputSchema) {
				(surface === "catalog"
					? staleCatalogInputSchemaTools
					: staleInputSchemaAppTools
				).add(toolName);
			}
			if (liveOutputSchema && storedOutputSchema !== liveOutputSchema) {
				(surface === "catalog"
					? staleCatalogOutputSchemaToolsFromLive
					: staleOutputSchemaAppToolsFromLive
				).add(toolName);
			}
		}
	}
	return {
		staleCatalogInputSchemaTools,
		staleCatalogOutputSchemaToolsFromLive,
		staleInputSchemaAppTools,
		staleOutputSchemaAppToolsFromLive,
	};
}
