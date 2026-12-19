import {
	buildCmsAuthHeaderCandidates,
	cmsAuthUnavailableToolResult,
} from "./cms-proxy-auth";
import { executeCmsRestRequest } from "./cms-proxy-rest-request";
import {
	cmsApiBaseUrl,
	cmsDoFetch,
	restResultToToolResult,
	type CmsProxyContext,
	type ToolResult,
} from "./cms-proxy-runtime";
import { tenantMcpError } from "./cms-proxy-tenant-mcp-credential";

// Native transfer steps checkpoint under a five-minute lease and can exceed
// ordinary REST latency. Aborting early strands that lease until expiry.
const CMS_TRANSFER_REQUEST_TIMEOUT_MS = 120_000;

/** Native transfer REST preserves a human caller's role, scopes and attribution. */
export async function callCmsTransferRest(
	ctx: CmsProxyContext,
	toolName: string,
	args: Record<string, unknown>,
): Promise<ToolResult> {
	const auth = buildCmsAuthHeaderCandidates(ctx);
	if (auth.length === 0) return cmsAuthUnavailableToolResult(ctx);
	const id = encodeURIComponent(String(args.operationId ?? ""));
	let method: "GET" | "POST" = "GET";
	let path: string;
	let body: Record<string, unknown> | undefined;
	switch (toolName) {
		case "site_transfer_capabilities":
			path = "/capabilities";
			break;
		case "site_export_start":
			method = "POST";
			path = "/exports";
			body = args.comments === undefined ? {} : { comments: args.comments };
			break;
		case "site_export_status":
			method = args.advance === false ? "GET" : "POST";
			path = `/exports/${id}${args.advance === false ? "" : "/advance"}`;
			break;
		case "site_import_analyze":
			method = "POST";
			path = `/imports/${id}/analyze`;
			body = args.decisions === undefined ? {} : { decisions: args.decisions };
			break;
		case "site_import_start":
			method = "POST";
			path = `/imports/${id}/execute`;
			body = { packageDigest: args.packageDigest, planDigest: args.planDigest };
			break;
		case "site_import_status":
			path = `/imports/${id}`;
			break;
		case "site_import_resume":
			method = "POST";
			path = `/imports/${id}/advance`;
			break;
		case "site_import_receipt":
			path = `/imports/${id}/receipt`;
			break;
		default:
			return tenantMcpError("CMS_ERROR", `Unknown transfer tool: ${toolName}`);
	}
	const result = await executeCmsRestRequest(
		auth,
		cmsDoFetch(ctx),
		method,
		`${cmsApiBaseUrl(ctx)}/admin/transfer${path}`,
		body,
		CMS_TRANSFER_REQUEST_TIMEOUT_MS,
	);
	return restResultToToolResult(method, path, result);
}
