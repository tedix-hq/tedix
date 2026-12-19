import type { CmsCoreStoreEnv } from "./core-store";

export interface MarketingEnv extends CmsCoreStoreEnv {
	PLATFORM_DB: D1Database;
	API_SERVICE?: Fetcher;
	API_URL: string;
	SESSION: KVNamespace;
	CLI_RELEASES: R2Bucket;
	TENANT_BUNDLES: R2Bucket;
	CLI_DOWNLOAD_HOST: string;
	MARKETING_SITE_SLUG: string;
	CATALOG_SEARCH_RATE_LIMITER?: RateLimit;
	MARKETING_DOMAINS: string;
	CATALOG_FEED_NAME: string;
	GIT_SHA?: string;
	TEDIX_MARKETING_ORG_ID: string;
	TEDIX_CMO_TEDI_ID: string;
	TEDIX_DEMAND_OBJECTIVE_ID: string;
	TEDIX_DEMAND_PROJECT_ID: string;
	TEDIX_DEMAND_INTAKE_PARENT_ID: string;
}
