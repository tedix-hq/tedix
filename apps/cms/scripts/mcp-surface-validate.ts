#!/usr/bin/env bun

import { parseArgs } from "node:util";
import { validateCatalogSurface } from "./mcp-surface-catalog";
import { validateSiteBuilderSurface } from "./mcp-surface-site-builder";

const { values } = parseArgs({
	options: {
		"database-name": { type: "string" },
		"connection-label": { type: "string" },
		help: { default: false, type: "boolean" },
		json: { default: false, type: "boolean" },
		"require-fast-path": { default: false, type: "boolean" },
		"skip-d1": { default: false, type: "boolean" },
		"skip-operator-readback": { default: false, type: "boolean" },
		"skip-preview-status": { default: false, type: "boolean" },
		"skip-site-builder": { default: false, type: "boolean" },
		"site-builder-url": {
			type: "string",
		},
	},
	strict: false,
});

const siteBuilderUrl = String(values["site-builder-url"] ?? "");
const databaseName = String(values["database-name"] ?? "");

if (values.help) {
	console.log(`Usage: bun run cms:mcp:validate [options]

Validates the CMS MCP publication chain:
  Site Builder MCP tools/list -> app_catalog_mcp_tools -> base cms app_tools
and verifies tenant proxy apps still keep zero direct tool rows. The D1 pass
also checks the operator schemas tedis rely on for native content filtering,
site orientation, author discovery, byline-credit readback, and scheduled publishing.

Options:
  --json                  Print machine-readable JSON.
  --require-fast-path     Fail unless read-only operator tools return the sandbox-free fast-path header.
  --skip-site-builder           Skip live Site Builder MCP tools/list.
  --skip-operator-readback Skip live get_site_overview readback.
  --skip-preview-status   Skip live Site Builder theme_preview_status call.
  --skip-d1               Skip production D1 catalog/app readback.
  --site-builder-url <url>      Required Site Builder MCP endpoint.
  --connection-label <slug> Required target tenant connection label.
  --database-name <name>  Required D1 database name or apps/api binding.

Needs the installation's Cloudflare credentials in the environment
(CLOUDFLARE_API_TOKEN with D1 edit access, plus CLOUDFLARE_ACCOUNT_ID) for the
remote D1 calls, which resolve the database through apps/api/wrangler.jsonc,
and PLATFORM_SERVICE_TOKEN for the Site Builder calls. Provide the endpoint,
tenant connection label and database target explicitly:
  bun run cms:mcp:validate -- --site-builder-url <url> --connection-label <slug> --database-name <name> --json
`);
	process.exit(0);
}

if (
	!values["skip-site-builder"] &&
	(!siteBuilderUrl || !values["connection-label"])
) {
	fail(
		"--site-builder-url and --connection-label are required unless --skip-site-builder is set",
	);
}
if (!values["skip-d1"] && !databaseName) {
	fail("--database-name is required unless --skip-d1 is set");
}

function fail(message: string): never {
	throw new Error(message);
}

const issues: string[] = [];
const live = values["skip-site-builder"]
	? undefined
	: await validateSiteBuilderSurface(
			{
				url: siteBuilderUrl,
				connectionLabel: String(values["connection-label"]),
				requireFastPath: Boolean(values["require-fast-path"]),
				skipOperatorReadback: Boolean(values["skip-operator-readback"]),
				skipPreviewStatus: Boolean(values["skip-preview-status"]),
			},
			issues,
		);
const stored = values["skip-d1"]
	? undefined
	: validateCatalogSurface(databaseName, live?.liveToolsByName, issues);
const result = {
	issues,
	ok: issues.length === 0,
	...(live && { siteBuilder: live.siteBuilder }),
	...stored,
};

if (values.json) {
	console.log(JSON.stringify(result, null, 2));
} else if (result.ok) {
	console.log("CMS MCP surface validation passed.");
	if (result.siteBuilder)
		console.log(`Site Builder tools: ${result.siteBuilder.toolCount}`);
	if (result.catalog && result.d1) {
		console.log(
			`D1 catalog/app tools: ${result.catalog.activeTools}/${result.d1.baseAppEnabledTools}`,
		);
	}
} else {
	console.error("CMS MCP surface validation failed:");
	for (const issue of issues) console.error(`- ${issue}`);
}

process.exit(result.ok ? 0 : 1);
