import { fileURLToPath } from "node:url";
import { remoteD1ExecuteSync } from "../../../scripts/lib/remote-d1.ts";
import {
	findSchemaDrift,
	operatorSchemaIssuesSql,
	previewOutputSchemaIsStale,
	themeArtifactSchemaIssuesSql,
	type SchemaIssueRow,
	type StoredToolSchema,
} from "./mcp-surface-schema-checks";
import {
	EXPECTED_CONTENT_OPERATOR_TOOLS,
	EXPECTED_PREVIEW_LIFECYCLE_TOOLS,
	EXPECTED_THEME_CONTROL_TOOLS,
	missingExpected,
	type SiteBuilderTool,
} from "./mcp-surface-tools";

const apiCwd = fileURLToPath(new URL("../../api", import.meta.url));

type CatalogRow = StoredToolSchema & {
	active_tools?: number;
	base_app_enabled_tools?: number;
	base_app_tools?: number;
	direct_tool_rows?: number;
	mcp_tool_count?: number | null;
	slug?: string;
	tool_id?: string;
};

function runD1<T>(database: string, sql: string): { results: T[] }[] {
	return remoteD1ExecuteSync({
		database,
		sql,
		cwd: apiCwd,
		caller: "apps/cms/scripts/mcp-surface-validate.ts",
	}) as { results: T[] }[];
}

function toolListLiteral(tools: readonly string[]): string {
	return tools.map((tool) => `'${tool}'`).join(", ");
}

export function validateCatalogSurface(
	databaseName: string,
	liveToolsByName: ReadonlyMap<string, SiteBuilderTool> | undefined,
	issues: string[],
) {
	const expectedTools = toolListLiteral(EXPECTED_THEME_CONTROL_TOOLS);
	const contentOperatorTools = toolListLiteral(EXPECTED_CONTENT_OPERATOR_TOOLS);
	const previewLifecycleTools = toolListLiteral(
		EXPECTED_PREVIEW_LIFECYCLE_TOOLS,
	);
	const allExpectedTools = toolListLiteral([
		...new Set([
			...EXPECTED_THEME_CONTROL_TOOLS,
			...EXPECTED_CONTENT_OPERATOR_TOOLS,
		]),
	]);
	const [
		catalog,
		catalogThemeTools,
		catalogContentOperatorTools,
		appCounts,
		missingAppRows,
		staleCatalogOutputSchemas,
		staleAppOutputSchemas,
		proxyRows,
		schemaRows,
	] = runD1<CatalogRow>(
		databaseName,
		`
SELECT ac.mcp_tool_count, COUNT(mt.id) AS active_tools
FROM app_catalog ac
LEFT JOIN app_catalog_mcp_tools mt
  ON mt.catalog_app_id = ac.id AND mt.removed_at IS NULL
WHERE ac.slug = 'cms'
GROUP BY ac.id, ac.mcp_tool_count;

SELECT mt.tool_name
FROM app_catalog_mcp_tools mt
WHERE mt.catalog_app_id = (SELECT id FROM app_catalog WHERE slug='cms')
  AND mt.removed_at IS NULL
  AND mt.tool_name IN (${expectedTools})
ORDER BY mt.tool_name;

SELECT mt.tool_name
FROM app_catalog_mcp_tools mt
WHERE mt.catalog_app_id = (SELECT id FROM app_catalog WHERE slug='cms')
  AND mt.removed_at IS NULL
  AND mt.tool_name IN (${contentOperatorTools})
ORDER BY mt.tool_name;

SELECT COUNT(t.id) AS base_app_tools,
       SUM(CASE WHEN t.enabled THEN 1 ELSE 0 END) AS base_app_enabled_tools
FROM app_tools t
JOIN apps a ON a.id = t.app_id
WHERE a.slug = 'cms';

SELECT mt.tool_name, COALESCE(t.enabled, 0) AS enabled
FROM app_catalog_mcp_tools mt
LEFT JOIN apps a ON a.slug = 'cms'
LEFT JOIN app_tools t ON t.app_id = a.id AND t.tool_id = mt.tool_name
WHERE mt.catalog_app_id = (SELECT id FROM app_catalog WHERE slug='cms')
  AND mt.removed_at IS NULL
  AND (t.id IS NULL OR t.enabled != 1)
ORDER BY mt.tool_name;

SELECT mt.tool_name
FROM app_catalog_mcp_tools mt
WHERE mt.catalog_app_id = (SELECT id FROM app_catalog WHERE slug='cms')
  AND mt.removed_at IS NULL
  AND mt.tool_name IN (${previewLifecycleTools})
  AND (
    ${previewOutputSchemaIsStale("mt.output_schema")}
  )
ORDER BY mt.tool_name;

SELECT t.tool_id
FROM app_tools t
JOIN apps a ON a.id = t.app_id
WHERE a.slug = 'cms'
  AND t.tool_id IN (${previewLifecycleTools})
  AND (
    ${previewOutputSchemaIsStale("t.output_schema")}
  )
ORDER BY t.tool_id;

SELECT a.slug, COUNT(t.id) AS direct_tool_rows
FROM apps a
LEFT JOIN app_tools t ON t.app_id = a.id
WHERE a.slug LIKE 'cms-%'
GROUP BY a.slug
ORDER BY a.slug;

SELECT 'catalog' AS surface, mt.tool_name AS tool_name, mt.input_schema, mt.output_schema
FROM app_catalog_mcp_tools mt
WHERE mt.catalog_app_id = (SELECT id FROM app_catalog WHERE slug='cms')
  AND mt.removed_at IS NULL
  AND mt.tool_name IN (${allExpectedTools})
UNION ALL
SELECT 'base_app' AS surface, t.tool_id AS tool_name, t.input_schema, t.output_schema
FROM app_tools t
JOIN apps a ON a.id = t.app_id
WHERE a.slug = 'cms'
  AND t.tool_id IN (${allExpectedTools})
ORDER BY surface, tool_name;
`,
	);

	const [operatorSchemaIssues] = runD1<SchemaIssueRow>(
		databaseName,
		operatorSchemaIssuesSql(contentOperatorTools),
	);
	const [themeArtifactSchemaIssues] = runD1<SchemaIssueRow>(
		databaseName,
		themeArtifactSchemaIssuesSql,
	);

	const catalogRow = catalog.results[0] ?? {};
	const catalogThemeToolNames = catalogThemeTools.results
		.map((row) => row.tool_name)
		.filter((name): name is string => typeof name === "string");
	const catalogContentOperatorToolNames = catalogContentOperatorTools.results
		.map((row) => row.tool_name)
		.filter((name): name is string => typeof name === "string");
	const missingCatalogThemeTools = missingExpected(
		EXPECTED_THEME_CONTROL_TOOLS,
		catalogThemeToolNames,
	);
	const missingCatalogContentOperatorTools = missingExpected(
		EXPECTED_CONTENT_OPERATOR_TOOLS,
		catalogContentOperatorToolNames,
	);
	const missingOrDisabledAppTools = missingAppRows.results
		.map((row) => row.tool_name)
		.filter((name): name is string => typeof name === "string");
	const staleCatalogOutputSchemaTools = staleCatalogOutputSchemas.results
		.map((row) => row.tool_name)
		.filter((name): name is string => typeof name === "string");
	const staleOutputSchemaAppTools = staleAppOutputSchemas.results
		.map((row) => row.tool_id)
		.filter((name): name is string => typeof name === "string");
	const {
		staleCatalogInputSchemaTools,
		staleCatalogOutputSchemaToolsFromLive,
		staleInputSchemaAppTools,
		staleOutputSchemaAppToolsFromLive,
	} = findSchemaDrift(schemaRows.results, liveToolsByName);
	const contentOperatorSchemaIssues = operatorSchemaIssues.results.map(
		(row) => ({
			issue: String(row.issue),
			surface: row.surface === "base_app" ? "base_app" : "catalog",
			tool: String(row.tool_name),
		}),
	);
	const themeArtifactOperatorSchemaIssues =
		themeArtifactSchemaIssues.results.map((row) => ({
			issue: String(row.issue),
			surface: row.surface === "base_app" ? "base_app" : "catalog",
			tool: String(row.tool_name),
		}));
	const proxyDirectToolRows = proxyRows.results.map((row) => ({
		slug: String(row.slug),
		directToolRows: Number(row.direct_tool_rows ?? 0),
	}));
	const baseCounts = appCounts.results[0] ?? {};

	if (missingCatalogThemeTools.length > 0) {
		issues.push(
			`Catalog snapshot missing theme-control tools: ${missingCatalogThemeTools.join(", ")}`,
		);
	}
	if (missingCatalogContentOperatorTools.length > 0) {
		issues.push(
			`Catalog snapshot missing content-operator tools: ${missingCatalogContentOperatorTools.join(", ")}`,
		);
	}
	if (missingOrDisabledAppTools.length > 0) {
		issues.push(
			`Base cms app missing or disabled tools: ${missingOrDisabledAppTools.join(", ")}`,
		);
	}
	if (staleCatalogOutputSchemaTools.length > 0) {
		issues.push(
			`Catalog preview lifecycle tools have stale output schemas: ${staleCatalogOutputSchemaTools.join(", ")}`,
		);
	}
	if (staleOutputSchemaAppTools.length > 0) {
		issues.push(
			`Base cms preview lifecycle tools have stale output schemas: ${staleOutputSchemaAppTools.join(", ")}`,
		);
	}
	if (staleCatalogInputSchemaTools.size > 0) {
		issues.push(
			`Catalog tools have input schemas that differ from live Site Builder: ${Array.from(staleCatalogInputSchemaTools).join(", ")}`,
		);
	}
	if (staleInputSchemaAppTools.size > 0) {
		issues.push(
			`Base cms tools have input schemas that differ from live Site Builder: ${Array.from(staleInputSchemaAppTools).join(", ")}`,
		);
	}
	if (staleCatalogOutputSchemaToolsFromLive.size > 0) {
		issues.push(
			`Catalog tools have output schemas that differ from live Site Builder: ${Array.from(staleCatalogOutputSchemaToolsFromLive).join(", ")}`,
		);
	}
	if (staleOutputSchemaAppToolsFromLive.size > 0) {
		issues.push(
			`Base cms tools have output schemas that differ from live Site Builder: ${Array.from(staleOutputSchemaAppToolsFromLive).join(", ")}`,
		);
	}
	if (contentOperatorSchemaIssues.length > 0) {
		issues.push(
			`Content-operator tool schemas are stale: ${contentOperatorSchemaIssues
				.map((row) => `${row.surface}/${row.tool}/${row.issue}`)
				.join(", ")}`,
		);
	}
	if (themeArtifactOperatorSchemaIssues.length > 0) {
		issues.push(
			`Theme Artifact tool schemas are stale: ${themeArtifactOperatorSchemaIssues
				.map((row) => `${row.surface}/${row.tool}/${row.issue}`)
				.join(", ")}`,
		);
	}
	for (const proxy of proxyDirectToolRows) {
		if (proxy.directToolRows !== 0) {
			issues.push(
				`Proxy app ${proxy.slug} has ${proxy.directToolRows} direct tool rows; expected 0`,
			);
		}
	}
	if (
		Number(catalogRow.active_tools ?? 0) !==
		Number(baseCounts.base_app_enabled_tools ?? 0)
	) {
		issues.push(
			`Catalog active tool count (${catalogRow.active_tools ?? 0}) does not match base cms enabled rows (${baseCounts.base_app_enabled_tools ?? 0})`,
		);
	}

	const catalogReadback = {
		activeTools: Number(catalogRow.active_tools ?? 0),
		mcpToolCount:
			catalogRow.mcp_tool_count === null ||
			catalogRow.mcp_tool_count === undefined
				? null
				: Number(catalogRow.mcp_tool_count),
		missingExpectedThemeTools: missingCatalogThemeTools,
		missingExpectedContentOperatorTools: missingCatalogContentOperatorTools,
	};
	const d1 = {
		baseAppTools: Number(baseCounts.base_app_tools ?? 0),
		baseAppEnabledTools: Number(baseCounts.base_app_enabled_tools ?? 0),
		missingOrDisabledAppTools,
		staleCatalogInputSchemaTools: Array.from(staleCatalogInputSchemaTools),
		staleCatalogOutputSchemaTools,
		staleInputSchemaAppTools: Array.from(staleInputSchemaAppTools),
		staleOutputSchemaAppTools,
		operatorSchemaIssues: contentOperatorSchemaIssues,
		themeArtifactSchemaIssues: themeArtifactOperatorSchemaIssues,
		proxyDirectToolRows,
	};
	return { catalog: catalogReadback, d1 };
}
