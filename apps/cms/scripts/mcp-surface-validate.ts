#!/usr/bin/env bun

import { parseArgs } from "node:util";
import { validateSiteBuilderSurface } from "./mcp-surface-site-builder";

const { values } = parseArgs({
	options: {
		"connection-label": { type: "string" },
		help: { default: false, type: "boolean" },
		json: { default: false, type: "boolean" },
		"require-fast-path": { default: false, type: "boolean" },
		"skip-operator-readback": { default: false, type: "boolean" },
		"skip-preview-status": { default: false, type: "boolean" },
		"site-builder-url": {
			type: "string",
		},
	},
	strict: false,
});

const siteBuilderUrl = String(values["site-builder-url"] ?? "");

if (values.help) {
	console.log(`Usage: bun run cms:mcp:validate [options]

Checks the live Site Builder MCP endpoint: the theme-control and content-operator
tools it lists, theme preview status, and the get_site_overview readback.

Options:
  --json                  Print machine-readable JSON.
  --require-fast-path     Fail unless read-only operator tools return the sandbox-free fast-path header.
  --skip-operator-readback Skip live get_site_overview readback.
  --skip-preview-status   Skip live Site Builder theme_preview_status call.
  --site-builder-url <url>      Required Site Builder MCP endpoint.
  --connection-label <slug> Required target tenant connection label.

Needs PLATFORM_SERVICE_TOKEN in the environment. Provide the endpoint and tenant
connection label explicitly:
  bun run cms:mcp:validate -- --site-builder-url <url> --connection-label <slug> --json
`);
	process.exit(0);
}

if (!siteBuilderUrl || !values["connection-label"]) {
	throw new Error("--site-builder-url and --connection-label are required");
}

const issues: string[] = [];
const siteBuilder = await validateSiteBuilderSurface(
	{
		url: siteBuilderUrl,
		connectionLabel: String(values["connection-label"]),
		requireFastPath: Boolean(values["require-fast-path"]),
		skipOperatorReadback: Boolean(values["skip-operator-readback"]),
		skipPreviewStatus: Boolean(values["skip-preview-status"]),
	},
	issues,
);
const result = { issues, ok: issues.length === 0, siteBuilder };

if (values.json) {
	console.log(JSON.stringify(result, null, 2));
} else if (result.ok) {
	console.log("CMS MCP surface validation passed.");
	console.log(`Site Builder tools: ${siteBuilder.toolCount}`);
} else {
	console.error("CMS MCP surface validation failed:");
	for (const issue of issues) console.error(`- ${issue}`);
}

process.exit(result.ok ? 0 : 1);
