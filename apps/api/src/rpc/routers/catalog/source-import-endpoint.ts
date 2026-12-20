import { baseErrorConstructors } from "@tedix/api-contract/errors";
import type { CreateFromEndpointInput } from "@tedix/api-contract/schemas/catalog-ingestion";
import { validateUrl } from "@tedix/ssrf-guard";
import {
	createCatalogScanFetch,
	externalCatalogScanHeaders,
	resolveCatalogBuilderSite,
} from "../../../lib/catalog-internal-scan";
import type { BaseContext } from "../../context";
import { ErrorCodes, createError } from "../../orpc";

export async function prepareCatalogEndpointScan(
	mcpEndpointUrl: string,
	input: CreateFromEndpointInput,
	context: BaseContext,
) {
	const { db } = context;
	const {
		authHeaders: rawAuthHeaders,
		connectionId,
		connectionHeader,
		connectionTemplate,
	} = input;
	// Tedix-served MCP endpoints (`builder.tedix.dev/mcp`, tenant
	// `{slug}.mcp.tedix.dev`) are legitimate catalog sources; local names and
	// private/loopback/metadata IPs in every textual form are not.
	if (validateUrl(mcpEndpointUrl, { allowHttp: true, allowTedixHosts: true })) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Private or loopback URLs are not allowed",
		);
	}

	const fetchFn = createCatalogScanFetch(mcpEndpointUrl, context.env, () =>
		resolveCatalogBuilderSite(db, { organizationId: context.organizationId }),
	);
	let authHeaders = fetchFn
		? undefined
		: externalCatalogScanHeaders(
				rawAuthHeaders,
				context.env.PLATFORM_SERVICE_TOKEN,
			);
	// Resolve the caller's credential, then the tenant credential.
	if (!fetchFn && connectionId && !authHeaders && context.organizationId) {
		const managementKey = context.env.DESCOPE_MANAGEMENT_KEY;
		if (!managementKey) {
			throw baseErrorConstructors.SERVICE_UNAVAILABLE({
				message: "Connection lookup is unavailable",
			});
		}

		let resolvedToken: string | undefined;
		let resolvedVia = "";
		const { getManagementClient } = await import("@tedix/auth/client");
		const { fetchConnectionToken, fetchTenantConnectionToken } =
			await import("@tedix/auth/connections");
		const { getOrganizationById } =
			await import("@tedix/db/queries/organizations/records");
		const descopeClient = getManagementClient({
			DESCOPE_PROJECT_ID: context.env.DESCOPE_PROJECT_ID,
			DESCOPE_MANAGEMENT_KEY: managementKey,
			DESCOPE_BASE_URL: context.env.DESCOPE_BASE_URL,
		});
		const callerUserId = context.user?.sub;
		if (callerUserId) {
			try {
				const userResult = await fetchConnectionToken(
					descopeClient,
					connectionId,
					callerUserId,
				);
				if (userResult?.accessToken) {
					resolvedToken = userResult.accessToken;
					resolvedVia = "descope-user";
				}
			} catch {
				/* non-fatal */
			}
		}
		if (!resolvedToken) {
			const org = await getOrganizationById(db, context.organizationId);
			if (org?.descopeTenantId) {
				try {
					const tenantResult = await fetchTenantConnectionToken(
						descopeClient,
						connectionId,
						org.descopeTenantId,
					);
					if (tenantResult?.accessToken) {
						resolvedToken = tenantResult.accessToken;
						resolvedVia = "descope-tenant";
					}
				} catch {
					/* non-fatal */
				}
			}
		}
		if (!resolvedToken) {
			throw baseErrorConstructors.NOT_FOUND({
				message: "No connection found. Store it via the connections API.",
			});
		}
		const header = connectionHeader || "Authorization";
		const template = connectionTemplate || "{token}";
		authHeaders = externalCatalogScanHeaders(
			{ [header]: template.replace("{token}", resolvedToken) },
			context.env.PLATFORM_SERVICE_TOKEN,
		);
		console.log(
			`[Catalog] Resolved connectionId="${connectionId}" via ${resolvedVia}, header=${header}`,
		);
	}

	return { fetchFn, authHeaders };
}
