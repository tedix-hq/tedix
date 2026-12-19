import { calendarQuery } from "emdash/api/schemas";
import { asRecord } from "@tedix/api-contract/utils/is-record";
import {
	buildCmsAuthHeaderCandidates,
	cmsAuthUnavailableToolResult,
} from "./cms-proxy-auth";
import {
	callCmsBylineUpdateWithMerge,
	callCmsListContentAuthors,
	callCmsListContentBylineEntries,
} from "./cms-proxy-bylines";
import { executeCmsRestRequest } from "./cms-proxy-rest-request";
import { REST_ROUTES } from "./cms-proxy-rest-routes";
import {
	callCmsRestViaTenantMcp,
	shouldForwardCmsRestToTenantMcp,
} from "./cms-proxy-tenant-mcp-forwards";
import { tenantMcpError } from "./cms-proxy-tenant-mcp-credential";
import {
	apiData,
	cmsApiBaseUrl,
	cmsDoFetch,
	cmsContentCreateSuccessToolResult,
	restResultToToolResult,
	hasOwn,
	type CmsProxyContext,
	type ToolResult,
} from "./cms-proxy-runtime";

export async function callCmsRest(
	ctx: CmsProxyContext,
	toolName: string,
	args: Record<string, unknown>,
): Promise<ToolResult> {
	const authCandidates = buildCmsAuthHeaderCandidates(ctx);
	if (authCandidates.length === 0) return cmsAuthUnavailableToolResult(ctx);

	const route = REST_ROUTES[toolName];
	if (!route) {
		return {
			content: [
				{ type: "text", text: `[CMS_ERROR] Unknown tool: ${toolName}` },
			],
			isError: true,
		};
	}

	if (shouldForwardCmsRestToTenantMcp(ctx, toolName, args)) {
		const nativeResult = await callCmsRestViaTenantMcp(ctx, toolName, args);
		const discoveryUnauthorized =
			nativeResult.isError === true &&
			nativeResult.content[0]?.text.startsWith(
				"[CMS_MCP_DISCOVERY_FAILED] Tenant MCP discovery failed (401)",
			) === true;
		// Discovery happens before tools/call. For reads only, the trusted
		// service-binding REST path can recover when the tenant MCP bearer path
		// is unavailable. Never replay a mutation after an auth error.
		if (
			discoveryUnauthorized &&
			route.method === "GET" &&
			ctx.internalAuthToken
		) {
			return callCmsRest({ ...ctx, serviceApiKey: undefined }, toolName, args);
		}
		return nativeResult;
	}

	const baseUrl = cmsApiBaseUrl(ctx);

	const doFetch = cmsDoFetch(ctx);

	if (toolName === "list_calendar_entries") {
		const parsed = calendarQuery.safeParse(args);
		if (!parsed.success)
			return {
				content: [
					{ type: "text", text: `[CMS_ERROR] ${parsed.error.message}` },
				],
				isError: true,
			};
	}

	const path = route.path(args);
	const queryParams = route.query?.(args) ?? {};
	const qs = new URLSearchParams(queryParams).toString();
	const url = `${baseUrl}${path}${qs ? `?${qs}` : ""}`;

	const body = route.body?.(args);

	try {
		if (toolName === "list_content_byline_entries") {
			return await callCmsListContentBylineEntries(
				authCandidates,
				doFetch,
				baseUrl,
				args,
			);
		}
		if (toolName === "list_content_authors") {
			return await callCmsListContentAuthors(
				authCandidates,
				doFetch,
				baseUrl,
				args,
			);
		}
		if (toolName === "byline_update") {
			return await callCmsBylineUpdateWithMerge(
				authCandidates,
				doFetch,
				baseUrl,
				args,
			);
		}
		if (toolName === "schema_update_collection" && asRecord(args.admin)) {
			const admin = asRecord(args.admin)!;
			if (!hasOwn(admin, "listColumns") || !hasOwn(admin, "quickCreate")) {
				const current = await executeCmsRestRequest(
					authCandidates,
					doFetch,
					"GET",
					url,
					undefined,
				);
				if (!current.ok) return restResultToToolResult("GET", path, current);
				const data = apiData(current.json);
				const existing = asRecord(
					data?.item ?? (data?.slug === args.slug ? data : null),
				);
				if (!existing)
					return tenantMcpError(
						"CMS_ERROR",
						"Could not read existing collection admin settings",
					);
				const existingAdmin = asRecord(existing.admin) ?? {};
				body!.admin = {
					...(hasOwn(existingAdmin, "listColumns")
						? { listColumns: existingAdmin.listColumns }
						: {}),
					...(hasOwn(existingAdmin, "quickCreate")
						? { quickCreate: existingAdmin.quickCreate }
						: {}),
					...admin,
				};
			}
		}

		const result = await executeCmsRestRequest(
			authCandidates,
			doFetch,
			route.method,
			url,
			body,
		);
		if (toolName === "content_create" && result.ok) {
			return cmsContentCreateSuccessToolResult(result.json, args);
		}
		return restResultToToolResult(route.method, path, result);
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		return {
			content: [{ type: "text", text: `[CMS_ERROR] ${msg}` }],
			isError: true,
		};
	}
}
