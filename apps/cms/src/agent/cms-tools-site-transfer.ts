import type * as z from "zod";
import { getCmsSiteOverview } from "./cms-proxy-site-overview";
import { prepareSiteTransferExport } from "./cms-proxy-transfer-export";
import { createSiteTransferImport } from "./cms-proxy-transfer-import";
import { CMS_PROXY_SITE_SCHEMAS } from "./cms-proxy-site-schemas";
import type { ProxyToolSpec } from "./cms-tool-factories";

export const SITE_TRANSFER_TOOL_SPECS: readonly ProxyToolSpec[] = [
	{
		name: "site_transfer_prepare_export",
		kind: "transfer",
		title: "Prepare Same-Org Site Export",
		description:
			"Verify an Emdash 0.42 export manifest for two active sites owned by the same organization. Returns metadata only.",
		input: CMS_PROXY_SITE_SCHEMAS.site_transfer_prepare_export.input,
		annotations: { readOnlyHint: true },
		execute: async (ctx, args) =>
			prepareSiteTransferExport(
				ctx,
				args as z.infer<
					typeof CMS_PROXY_SITE_SCHEMAS.site_transfer_prepare_export.input
				>,
			),
	},
	{
		name: "site_transfer_create_import",
		kind: "transfer",
		title: "Create Same-Org Site Import",
		description:
			"Create or resume a target import and copy one bounded page of missing package files. Stops before analysis and execution.",
		input: CMS_PROXY_SITE_SCHEMAS.site_transfer_create_import.input,
		execute: async (ctx, args) =>
			createSiteTransferImport(
				ctx,
				args as z.infer<
					typeof CMS_PROXY_SITE_SCHEMAS.site_transfer_create_import.input
				>,
			),
	},
	{
		name: "site_transfer_capabilities",
		kind: "transfer",
		title: "Get Site Transfer Capabilities",
		description:
			"Report Emdash package versions, limits, and whether this tenant can receive an import.",
		input: CMS_PROXY_SITE_SCHEMAS.site_transfer_capabilities.input,
		annotations: { readOnlyHint: true },
	},
	{
		name: "site_export_start",
		kind: "transfer",
		title: "Start Site Export",
		description:
			"Start a whole-site portable export. Returns an operation ID; download package bytes through the authenticated Emdash admin REST API.",
		input: CMS_PROXY_SITE_SCHEMAS.site_export_start.input,
	},
	{
		name: "site_export_status",
		kind: "transfer",
		title: "Get Site Export Status",
		description:
			"Advance one bounded export step by default and report progress; set advance=false for a read only status call.",
		input: CMS_PROXY_SITE_SCHEMAS.site_export_status.input,
	},
	{
		name: "site_import_analyze",
		kind: "transfer",
		title: "Analyze Site Import",
		description:
			"Analyze an uploaded package and return a bounded plan. Package bytes must be uploaded through authenticated Emdash admin REST.",
		input: CMS_PROXY_SITE_SCHEMAS.site_import_analyze.input,
	},
	{
		name: "site_import_start",
		kind: "transfer",
		title: "Start Site Import",
		description:
			"Start import of the analyzed package into an empty site using the exact package and plan digests.",
		input: CMS_PROXY_SITE_SCHEMAS.site_import_start.input,
		annotations: { destructiveHint: true },
	},
	{
		name: "site_import_status",
		kind: "transfer",
		title: "Get Site Import Status",
		description: "Read import progress without advancing it.",
		input: CMS_PROXY_SITE_SCHEMAS.site_import_status.input,
		annotations: { readOnlyHint: true },
	},
	{
		name: "site_import_resume",
		kind: "transfer",
		title: "Resume Site Import",
		description: "Run one bounded step of a started import.",
		input: CMS_PROXY_SITE_SCHEMAS.site_import_resume.input,
	},
	{
		name: "site_import_receipt",
		kind: "transfer",
		title: "Get Site Import Receipt",
		description: "Read the verified receipt and digests of a completed import.",
		input: CMS_PROXY_SITE_SCHEMAS.site_import_receipt.input,
		annotations: { readOnlyHint: true },
	},
	{
		name: "get_site_overview",
		kind: "proxy",
		title: "Get CMS Site Overview",
		description:
			"Return a compact operator context for this tenant: site template, live bundle and CSS revisions, settings, collections, fields, menus, taxonomies, plugins, auth modes, and workflow hints. Use this first when a tedi or kernel needs to operate a CMS efficiently.",
		input: CMS_PROXY_SITE_SCHEMAS.get_site_overview.input,
		output: CMS_PROXY_SITE_SCHEMAS.get_site_overview.output,
		annotations: { readOnlyHint: true },
		execute: async (ctx, args) => getCmsSiteOverview(ctx, args),
	},
];
