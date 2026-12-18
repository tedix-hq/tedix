/**
 * oRPC SEO Router
 *
 * Implements tenant-scoped provider-neutral SEO research plus Google Search
 * Console discovery and per-app `metadata.seoConfig` storage.
 *
 * Auth model:
 * - Caller is org-scoped (apps:read / apps:write).
 * - Per-procedure `requireAppForOrg` guards cross-org leakage.
 * - GSC OAuth access tokens come from the org's tenant-scoped token in
 *   Descope Token Vault, fetched via @tedix/auth/connections. Provider id
 *   defaults to `"google"` and can be overridden via env var
 *   GSC_PROVIDER_ID (e.g. a Descope outbound app id like "google-drive").
 * - Managed DataForSEO uses the hidden Worker credential plus an atomic
 *   Tedix service-credit reservation. Tenant BYOK is an operator fallback.
 */

import { seoOs } from "./seo-procedure-builder";
import {
	getBacklinksOverview,
	getDomainOverview,
	getSerpResults,
	researchKeywords,
} from "./seo-research-procedures";
import {
	getIndexingStatus,
	listSitemaps,
	querySearchAnalytics,
	submitSitemap,
} from "./seo-search-console-procedures";
import {
	deleteGoogleProperty,
	registerGoogleProperty,
	verifyGoogle,
} from "./seo-search-console-properties";
import { configure, getStatus } from "./seo-search-console-settings";

export const seoContractRouter = seoOs.router({
	researchKeywords,
	getSerpResults,
	getDomainOverview,
	getBacklinksOverview,
	querySearchAnalytics,
	getIndexingStatus,
	listSitemaps,
	submitSitemap,
	verifyGoogle,
	registerGoogleProperty,
	deleteGoogleProperty,
	getStatus,
	configure,
});
