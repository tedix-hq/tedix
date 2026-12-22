import type { TenantBundle } from "@tedix/db/schema/tenant-bundles";
import type { OrgInfo } from "./cms-org-info";
import type { Env } from "./env";
import { protectLeadFormIp } from "./lead-ip-hash";
import { tenantRuntimeCacheKey } from "./tenant-cache-key";
import { getTenantEntrypoint, tenantLoaderRecovery } from "./tenant-entrypoint";
import {
	deriveTenantHumanAuthKey,
	forwardCmsHumanAssertion,
} from "./tenant-human-auth";
import {
	deriveTenantInternalAuthToken,
	rewriteTenantInternalAuthHeader,
} from "./tenant-internal-auth";
import { fetchWithTenantLoaderRecovery } from "./tenant-loader-recovery";
import type { ParentSpans } from "./tenant-timing";

export async function prepareTenantRequest(options: {
	request: Request;
	normalizedPublicRequest: Request;
	normalizedRequest: Request;
	env: Env;
	ctx: ExecutionContext;
	org: OrgInfo;
	slug: string;
	bundle: TenantBundle;
	accountId: string;
	r2Token: string;
	restoreEpoch: number;
	pageRevision: string | undefined;
	spans: ParentSpans;
}) {
	const {
		request,
		normalizedPublicRequest,
		normalizedRequest,
		env,
		ctx,
		org,
		slug,
		bundle,
		accountId,
		r2Token,
		restoreEpoch,
		pageRevision,
		spans,
	} = options;
	const internalAuthToken = await deriveTenantInternalAuthToken(
		env.CMS_INTERNAL_AUTH_TOKEN,
		slug,
		bundle.version,
		restoreEpoch,
	);
	const humanAuthKey =
		org.humanAssertionBundleEtag === bundle.etag
			? await deriveTenantHumanAuthKey({
					sharedToken: env.CMS_INTERNAL_AUTH_TOKEN,
					siteId: org.siteId,
					slug,
					bundleEtag: bundle.etag,
				})
			: undefined;
	const tenantEntrypointArgs = {
		invocation: "fetch" as const,
		accountId,
		r2Token,
		bundle,
		internalAuthToken,
		humanAuthKey,
		org,
		slug,
		restoreEpoch,
		spans,
	};
	// Publication must also discard EmDash's isolate-lifetime settings cache.
	const baseLoaderKey = `${tenantRuntimeCacheKey(slug, bundle, org, env, pageRevision)}@restore:${restoreEpoch}`;

	// Authenticate the Studio header in the parent and forward only the
	// tenant-scoped value to the isolate.
	const internalRequest = rewriteTenantInternalAuthHeader(normalizedRequest, {
		sharedToken: env.CMS_INTERNAL_AUTH_TOKEN,
		tenantToken: internalAuthToken,
	});
	const tenantRequest = await forwardCmsHumanAssertion({
		original: normalizedPublicRequest,
		tenantRequest: internalRequest,
		sharedToken: env.CMS_INTERNAL_AUTH_TOKEN,
		key: humanAuthKey,
		expected: {
			siteId: org.siteId,
			slug,
			bundleEtag: bundle.etag,
			tenantId: org.descopeTenantId,
		},
	});
	const protectedTenantRequest = await protectLeadFormIp(tenantRequest, {
		originalRequest: request,
		secret: env.LEAD_FORM_IP_HASH_HMAC_KEY,
		slug,
	});
	if (protectedTenantRequest instanceof Response) {
		return { tenantRequest, response: protectedTenantRequest };
	}

	const fetchTenant = (tenantFetchRequest: Request) =>
		fetchWithTenantLoaderRecovery(
			tenantFetchRequest,
			baseLoaderKey,
			tenantLoaderRecovery,
			(loaderKey) =>
				getTenantEntrypoint(env, ctx, tenantEntrypointArgs, loaderKey),
			() => {
				console.warn("[cms-runtime] tenant loader clone version retry", {
					tenant: slug,
				});
			},
		);
	return { tenantRequest: protectedTenantRequest, fetchTenant };
}
