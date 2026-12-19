import { executeCmsRestRequest } from "./cms-proxy-rest-request";
import type { RestRoute } from "./cms-proxy-rest-types";
import {
	cmsApiBaseUrl,
	restResultToToolResult,
	type ToolResult,
} from "./cms-proxy-runtime";
import { tenantMcpError } from "./cms-proxy-tenant-mcp-credential";

/** One literal path segment; rejects traversal, separators and encoded input. */
export function isCmsPathSegment(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value.length > 0 &&
		value !== "." &&
		value !== ".." &&
		!/[\\/?#%\u0000-\u001f\u007f\uD800-\uDFFF]/u.test(value)
	);
}

/** Keep the tenant service credential on a fixed native route and reject redirects. */
export async function callCmsAgentRoute(
	env: {
		CMS_DISPATCH?: Fetcher;
		CMS_INTERNAL_AUTH_TOKEN?: string;
		ENVIRONMENT?: string;
	},
	orgSlug: string,
	request: {
		method: RestRoute["method"];
		path: string;
		query?: Record<string, string>;
		body?: Record<string, unknown>;
	},
): Promise<ToolResult> {
	const { CMS_DISPATCH: dispatch, CMS_INTERNAL_AUTH_TOKEN: token } = env;
	if (!dispatch || !token)
		return tenantMcpError("UNAUTHORIZED", "CMS agent service is unavailable");
	const baseUrl = cmsApiBaseUrl({
		orgSlug,
		environment: env.ENVIRONMENT || "production",
	});
	const url = new URL(`${baseUrl}${request.path}`);
	url.search = new URLSearchParams(request.query).toString();
	const result = await executeCmsRestRequest(
		[
			{
				source: "internal",
				headers: {
					Accept: "application/json",
					"X-EmDash-Request": "1",
					"X-Tedix-CMS-Internal-Auth": token,
				},
			},
		],
		(url, init) =>
			dispatch.fetch(new Request(url, { ...init, redirect: "manual" })),
		request.method,
		url.toString(),
		request.body,
	);
	return restResultToToolResult(request.method, request.path, result);
}
