import { describe, expect, it } from "vite-plus/test";

import { tenantRuntimeCacheKey } from "./tenant-cache-key";

const bundle = {
	etag: "active-bundle-etag",
	mainModule: "index.js",
	modulesJson: ["index.js"],
	r2Prefix: "tenant/v7",
	version: 7,
};

const org = {
	brandingJson: null,
	defaultLocale: "en",
	descopeTenantId: "org_example",
	publicPathPrefix: null,
	publicSiteUrl: "https://example.com",
	r2BucketName: "example-media",
	siteTitle: "Example",
	socialJson: null,
};

const env = { ENVIRONMENT: "production" };

describe("tenant Loader cache key", () => {
	it("recreates injected RPC references when the parent runtime deploys", () => {
		const before = tenantRuntimeCacheKey("example", bundle, org, {
			...env,
			GIT_SHA: "runtime-before",
		});
		const after = tenantRuntimeCacheKey("example", bundle, org, {
			...env,
			GIT_SHA: "runtime-after",
		});
		expect(after).not.toBe(before);
	});

	it("recreates public renderers when published content changes", () => {
		const privateRuntime = tenantRuntimeCacheKey("example", bundle, org, env);
		const before = tenantRuntimeCacheKey("example", bundle, org, env, "before");
		const after = tenantRuntimeCacheKey("example", bundle, org, env, "after");

		expect(before).not.toBe(privateRuntime);
		expect(after).not.toBe(before);
	});

	it("isolates human assertion capability from missing or stale bundle markers", () => {
		const missing = tenantRuntimeCacheKey("example", bundle, org, env);
		const current = tenantRuntimeCacheKey(
			"example",
			bundle,
			{ ...org, humanAssertionBundleEtag: bundle.etag },
			env,
		);
		const stale = tenantRuntimeCacheKey(
			"example",
			bundle,
			{ ...org, humanAssertionBundleEtag: "previous-bundle-etag" },
			env,
		);

		expect(current).not.toBe(missing);
		expect(current).not.toBe(stale);
	});
});
