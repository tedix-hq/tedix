import { coreQueryDb } from "@tedix/db/core-store/scope";
import { listTenantBundleVersions } from "@tedix/provisioning/cms";
import { deprovisionCms } from "@tedix/provisioning/cms-tenant-resources";
import {
	MCP_CORS_EXPOSE_HEADERS,
	MCP_CORS_HEADERS,
	MCP_CORS_METHODS,
	resolveCorsOrigin,
} from "@tedix/worker-kit/cors";
import { installHonoErrorHandlers } from "@tedix/worker-kit/errors";
import { Hono } from "hono";
import { cors } from "hono/cors";
import {
	getActiveCmsSiteForPermit,
	hasExactCmsDeprovisionAuthority,
} from "./agent/cms-restore-permit";
import { readThemeCommitRelease } from "./agent/deploy-live-theme";
import { getCmsTemplateSelection } from "./agent/storage";
import { themeArtifactRepoName } from "./agent/theme-artifact-repo";
import { listThemeCandidatePreviews } from "./agent/theme-candidate";
import {
	authenticateRequest,
	isAuthAuthorizedForOrg,
	isInternalDeploymentRequestAuthorized,
} from "./cms-auth";
import { mapImageGenerationStatus } from "./cms-deploy-status";
import { registerCmsMcpRoutes } from "./cms-mcp";
import { cmsPlatformHosts } from "./platform-hosts";
import { previewContainerHeaders } from "./preview-headers";
import { getSiteBuilderSandbox } from "./sandbox";
import type { AppEnv } from "./types";

export { DeployWorkflow } from "./agent/deploy-workflow";
export { ImageGenerationWorkflow } from "./agent/image-generation-workflow";
export { SiteBuilderSandboxRuntime } from "./container/site-builder-sandbox";
export { DirectoryBackupGateway } from "@cloudflare/sandbox";

const app = new Hono<AppEnv>();

installHonoErrorHandlers(app, { service: "cms" });

app.use("*", async (c, next) => {
	const { withCoreStore, TRACKED_CLOSE_DELAY_MS } =
		await import("@tedix/db/core-store/scope");
	// No CMS route calls executionCtx.waitUntil, so nothing outlives next().
	await withCoreStore(
		c.env,
		() => next(),
		(promise) => c.executionCtx.waitUntil(promise),
		TRACKED_CLOSE_DELAY_MS,
		`${c.req.method} ${c.req.path}`,
	);
});

app.use(
	"*",
	cors({
		origin: (origin, c) => {
			if (!origin) return origin;
			return resolveCorsOrigin(origin, {
				allowLocalhost: true,
				httpsSubdomainSuffixes: cmsPlatformHosts(c.env).platformDomains,
			});
		},
		allowMethods: [...MCP_CORS_METHODS],
		allowHeaders: [...MCP_CORS_HEADERS],
		exposeHeaders: [...MCP_CORS_EXPOSE_HEADERS],
		credentials: true,
	}),
);

// authz: public — unauthenticated liveness probe; returns no tenant data.
app.get("/health", (c) =>
	c.json({ status: "ok", service: "cms", deployedSha: c.env.GIT_SHA }),
);

registerCmsMcpRoutes(app);

app.post("/api/internal/deployments/:slug/workspace-page", async (c) => {
	const slug = c.req.param("slug");
	const auth = await authenticateRequest(c.req.raw, c.env);
	if (!isInternalDeploymentRequestAuthorized(auth, slug))
		return c.json({ error: "Internal service authorization required" }, 403);
	const { workspacePage } = await import("./workspace-page");
	return workspacePage(c.env, slug, await c.req.json());
});

app.get("/api/image-generation/:jobId", async (c) => {
	const auth = await authenticateRequest(c.req.raw, c.env);
	if (!auth.authenticated) {
		return c.json({ error: auth.error ?? "Unauthorized" }, auth.status ?? 401);
	}

	const jobId = c.req.param("jobId");
	const status = await mapImageGenerationStatus(c.env, jobId, (snapshotOrg) =>
		isAuthAuthorizedForOrg(auth, snapshotOrg, c.env),
	);
	if (status.status === "unknown") {
		return c.json(status, 404);
	}
	return c.json(status, status.status === "failed" ? 500 : 200);
});

async function purgeSiteBuilderObjects(
	bucket: R2Bucket,
	slug: string,
	siteId: string,
) {
	const prefixes = [
		`cms-builds/${slug}/`,
		`cms-preview-exec/${slug}/`,
		`cms-theme-artifacts/${slug}/`,
		`themes/${slug}/staging/`,
		`themes/deploy-status/cms-${siteId}-v`,
	];
	let deleted = 0;
	for (const prefix of prefixes) {
		// Always restart the prefix after a delete. A cursor over a mutating
		// listing can skip objects that move into an already-read page.
		for (let pageNumber = 0; pageNumber < 10_000; pageNumber++) {
			const page = await bucket.list({ prefix });
			const keys = page.objects.map((object) => object.key);
			if (keys.length === 0) break;
			await bucket.delete(keys);
			deleted += keys.length;
			if (pageNumber === 9_999)
				throw new Error(
					`CMS Builder cleanup exceeded 10,000 batches for ${prefix}`,
				);
		}
	}
	await bucket.delete(`_cms-service-keys/${slug}`);
	return deleted;
}

app.get("/api/internal/deployments/:slug/theme-version", async (c) => {
	const auth = await authenticateRequest(c.req.raw, c.env);
	const slug = c.req.param("slug");
	if (!isInternalDeploymentRequestAuthorized(auth, slug)) {
		return c.json({ error: "Internal service authorization required" }, 403);
	}
	const versions = await listTenantBundleVersions(
		{ bundlesBucket: c.env.BUNDLES_BUCKET, platformDb: coreQueryDb(c.env) },
		slug,
	);
	const active = versions.find((version) => version.isActive);
	if (!active) return c.json({ active: null });
	const release = await c.env.BUNDLES_BUCKET.get(
		`${slug}/v${active.version}/theme-release.json`,
	);
	return c.json({
		active: {
			sourceRevision: active.sourceRevision,
			release: release ? await release.json() : null,
		},
	});
});

app.get("/api/internal/deployments/:slug/theme-commits/:jobId", async (c) => {
	const auth = await authenticateRequest(c.req.raw, c.env);
	const slug = c.req.param("slug");
	if (!isInternalDeploymentRequestAuthorized(auth, slug)) {
		return c.json({ error: "Internal service authorization required" }, 403);
	}
	return c.json(
		await readThemeCommitRelease(c.env, slug, c.req.param("jobId")),
	);
});

app.get("/api/internal/deployments/:slug/resources", async (c) => {
	const auth = await authenticateRequest(c.req.raw, c.env);
	const slug = c.req.param("slug");
	if (!isInternalDeploymentRequestAuthorized(auth, slug)) {
		return c.json({ error: "Internal service authorization required" }, 403);
	}
	const durableObject: {
		state: "present" | "missing" | "unknown";
		error?: string;
	} = { state: "unknown" };
	if (c.env.CMS_DISPATCH && c.env.CMS_INTERNAL_AUTH_TOKEN) {
		try {
			const response = await c.env.CMS_DISPATCH.fetch(
				new Request(
					`${cmsPlatformHosts(c.env).tenantOrigin(slug)}/_tedix/internal/database-runtime/storage`,
					{
						headers: {
							"X-Tedix-CMS-Internal-Auth": c.env.CMS_INTERNAL_AUTH_TOKEN,
						},
					},
				),
			);
			const result = (await response.json()) as {
				storageState?: "present" | "missing";
				error?: string;
			};
			if (response.ok && result.storageState) {
				durableObject.state = result.storageState;
			} else {
				durableObject.error =
					result.error ?? `CMS runtime returned ${response.status}`;
			}
		} catch (error) {
			durableObject.error =
				error instanceof Error ? error.message : String(error);
		}
	} else {
		durableObject.error = "CMS runtime binding or internal token missing";
	}
	const theme: { state: "present" | "missing" | "unknown"; error?: string } = {
		state: "unknown",
	};
	try {
		if (!c.env.ARTIFACTS) throw new Error("Artifacts binding unavailable");
		const { readThemeArtifactHead } =
			await import("./agent/artifact-source-read");
		await readThemeArtifactHead({ orgSlug: slug, artifacts: c.env.ARTIFACTS });
		theme.state = "present";
	} catch (error) {
		theme.error = error instanceof Error ? error.message : String(error);
	}
	let themeCandidates;
	if (c.req.query("includeThemeCandidates") === "1") {
		const site = await getActiveCmsSiteForPermit(coreQueryDb(c.env), slug);
		const versions = await listTenantBundleVersions(
			{ platformDb: coreQueryDb(c.env), bundlesBucket: c.env.BUNDLES_BUCKET },
			slug,
		);
		themeCandidates = await listThemeCandidatePreviews(
			c.env.BUNDLES_BUCKET,
			site,
			versions.find((version) => version.isActive)?.version ?? null,
			cmsPlatformHosts(c.env).tenantOrigin(slug),
			c.env.CMS_INTERNAL_AUTH_TOKEN,
		);
	}
	return c.json({
		success: true,
		durableObject: { identifier: `EmDashDB:${slug}`, ...durableObject },
		theme: { identifier: themeArtifactRepoName(slug), ...theme },
		...(themeCandidates ? { themeCandidates } : {}),
	});
});

// Service-only read of content tables, for a site whose bundle cannot serve
// its own export.
app.get("/api/internal/deployments/:slug/content-rows", async (c) => {
	const auth = await authenticateRequest(c.req.raw, c.env);
	const slug = c.req.param("slug");
	if (
		!isInternalDeploymentRequestAuthorized(auth, slug) ||
		!/^[a-z][a-z0-9-]*$/.test(slug)
	) {
		return c.json({ error: "Internal service authorization required" }, 403);
	}
	if (!c.env.CMS_DISPATCH || !c.env.CMS_INTERNAL_AUTH_TOKEN) {
		return c.json({ error: "CMS runtime unavailable" }, 503);
	}
	const target = new URL(
		`${cmsPlatformHosts(c.env).tenantOrigin(slug)}/_tedix/internal/database-runtime/content-rows`,
	);
	target.search = new URL(c.req.url).search;
	const response = await c.env.CMS_DISPATCH.fetch(
		new Request(target, {
			headers: { "X-Tedix-CMS-Internal-Auth": c.env.CMS_INTERNAL_AUTH_TOKEN },
		}),
	);
	const headers = new Headers(response.headers);
	headers.set("Cache-Control", "no-store");
	return new Response(response.body, {
		status: response.status,
		statusText: response.statusText,
		headers,
	});
});

// Service-only undo of a finished deprovision's data loss. The runtime checks
// the deprovision receipt and refuses a database that holds content.
app.post("/api/internal/deployments/:slug/recover-deleted", async (c) => {
	const auth = await authenticateRequest(c.req.raw, c.env);
	const slug = c.req.param("slug");
	if (
		!isInternalDeploymentRequestAuthorized(auth, slug) ||
		!/^[a-z][a-z0-9-]*$/.test(slug)
	) {
		return c.json({ error: "Internal service authorization required" }, 403);
	}
	if (!c.env.CMS_DISPATCH || !c.env.CMS_INTERNAL_AUTH_TOKEN) {
		return c.json({ error: "CMS runtime unavailable" }, 503);
	}
	const response = await c.env.CMS_DISPATCH.fetch(
		new Request(
			`${cmsPlatformHosts(c.env).tenantOrigin(slug)}/_tedix/internal/database-runtime/recover-deleted`,
			{
				method: "POST",
				headers: {
					"X-Tedix-CMS-Internal-Auth": c.env.CMS_INTERNAL_AUTH_TOKEN,
				},
			},
		),
	);
	const headers = new Headers(response.headers);
	headers.set("Cache-Control", "no-store");
	return new Response(response.body, {
		status: response.status,
		statusText: response.statusText,
		headers,
	});
});

// Service-only published-fallback control. The API blocks last-good pages
// before archive and deprovision, so this must work for sites that never had a
// bundle and for paused sites; it does not require an active site.
app.post("/api/internal/deployments/:slug/published-fallback", async (c) => {
	const auth = await authenticateRequest(c.req.raw, c.env);
	const slug = c.req.param("slug");
	if (
		!isInternalDeploymentRequestAuthorized(auth, slug) ||
		!/^[a-z0-9][a-z0-9-]{0,62}$/.test(slug)
	) {
		return c.json({ error: "Internal service authorization required" }, 403);
	}
	if (!c.env.CMS_DISPATCH || !c.env.CMS_INTERNAL_AUTH_TOKEN) {
		return c.json({ error: "CMS runtime unavailable" }, 503);
	}
	const input = (await c.req.json().catch(() => null)) as {
		action?: unknown;
		token?: unknown;
		generation?: unknown;
	} | null;
	if (
		!input ||
		!["ticket", "block", "unblock"].includes(String(input.action)) ||
		!["lifecycle", "deprovision"].includes(String(input.token)) ||
		(input.generation !== undefined && typeof input.generation !== "string")
	)
		return c.json({ error: "Invalid fallback control" }, 400);
	const response = await c.env.CMS_DISPATCH.fetch(
		new Request(
			`${cmsPlatformHosts(c.env).tenantOrigin(slug)}/_tedix/internal/published-fallback`,
			{
				method: "POST",
				headers: {
					"X-Tedix-CMS-Internal-Auth": c.env.CMS_INTERNAL_AUTH_TOKEN,
					"Content-Type": "application/json",
				},
				body: JSON.stringify({
					slug,
					action: input.action,
					token: input.token,
					generation: input.generation,
				}),
			},
		),
	);
	const headers = new Headers(response.headers);
	headers.set("Cache-Control", "no-store");
	return new Response(response.body, {
		status: response.status,
		statusText: response.statusText,
		headers,
	});
});

// Service-only recovery capture. Exact tenant slug and fresh active-site state
// are checked before the runtime is asked for a primary SQLite bookmark.
app.post("/api/internal/deployments/:slug/recovery-bookmark", async (c) => {
	const auth = await authenticateRequest(c.req.raw, c.env);
	const slug = c.req.param("slug");
	if (
		!isInternalDeploymentRequestAuthorized(auth, slug) ||
		!/^[a-z][a-z0-9-]*$/.test(slug)
	) {
		return c.json({ error: "Internal service authorization required" }, 403);
	}
	const site = await getCmsTemplateSelection(coreQueryDb(c.env), slug);
	if (!site) return c.json({ error: "Active CMS site required" }, 404);
	if (!c.env.CMS_DISPATCH || !c.env.CMS_INTERNAL_AUTH_TOKEN) {
		return c.json({ error: "CMS runtime unavailable" }, 503);
	}
	const response = await c.env.CMS_DISPATCH.fetch(
		new Request(
			`${cmsPlatformHosts(c.env).tenantOrigin(slug)}/_tedix/internal/database-runtime/recovery-bookmark`,
			{
				method: "POST",
				headers: {
					"X-Tedix-CMS-Internal-Auth": c.env.CMS_INTERNAL_AUTH_TOKEN,
				},
			},
		),
	);
	const headers = new Headers(response.headers);
	headers.set("Cache-Control", "no-store");
	return new Response(response.body, {
		status: response.status,
		statusText: response.statusText,
		headers,
	});
});

// Service-only pass-through. The API supplies its owner-scoped site ID; Builder
// runtime rereads the exact active site and bundle for new captures. Archived
// sites retain status and purge access through the site-scoped workflow ID.
app.all("/api/internal/deployments/:slug/recovery-captures", async (c) => {
	const auth = await authenticateRequest(c.req.raw, c.env);
	const slug = c.req.param("slug");
	if (
		!isInternalDeploymentRequestAuthorized(auth, slug) ||
		!/^[a-z][a-z0-9-]*$/.test(slug)
	)
		return c.json({ error: "Internal service authorization required" }, 403);
	if (!["GET", "POST", "DELETE"].includes(c.req.method))
		return c.json({ error: "Method not allowed" }, 405);
	const siteId = new URL(c.req.url).searchParams.get("siteId");
	if (!siteId || !/^[0-9a-f-]{36}$/.test(siteId))
		return c.json({ error: "Site ID required" }, 400);
	if (!c.env.CMS_DISPATCH || !c.env.CMS_INTERNAL_AUTH_TOKEN)
		return c.json({ error: "CMS runtime unavailable" }, 503);
	const target = new URL(
		`${cmsPlatformHosts(c.env).tenantOrigin(slug)}/_tedix/internal/database-runtime/recovery-captures`,
	);
	target.search = new URL(c.req.url).search;
	const response = await c.env.CMS_DISPATCH.fetch(
		new Request(target, {
			method: c.req.method,
			headers: { "X-Tedix-CMS-Internal-Auth": c.env.CMS_INTERNAL_AUTH_TOKEN },
		}),
	);
	const headers = new Headers(response.headers);
	headers.set("Cache-Control", "no-store");
	return new Response(response.body, { status: response.status, headers });
});

/** Owner authorization happens in apps/api; this hop preserves service auth. */
app.all("/api/internal/deployments/:slug/site-restores", async (c) => {
	const auth = await authenticateRequest(c.req.raw, c.env);
	const slug = c.req.param("slug");
	if (
		!isInternalDeploymentRequestAuthorized(auth, slug) ||
		!/^[a-z][a-z0-9-]*$/.test(slug)
	)
		return c.json({ error: "Internal service authorization required" }, 403);
	if (c.req.method !== "GET" && c.req.method !== "POST")
		return c.json({ error: "Method not allowed" }, 405);
	const siteId = new URL(c.req.url).searchParams.get("siteId");
	if (!siteId || !/^[0-9a-f-]{36}$/.test(siteId))
		return c.json({ error: "Site ID required" }, 400);
	if (!c.env.CMS_DISPATCH || !c.env.CMS_INTERNAL_AUTH_TOKEN)
		return c.json({ error: "CMS runtime unavailable" }, 503);
	const target = new URL(
		`${cmsPlatformHosts(c.env).tenantOrigin(slug)}/_tedix/internal/database-runtime/site-restores`,
	);
	target.search = new URL(c.req.url).search;
	const response = await c.env.CMS_DISPATCH.fetch(
		new Request(target, {
			method: c.req.method,
			headers: {
				"X-Tedix-CMS-Internal-Auth": c.env.CMS_INTERNAL_AUTH_TOKEN,
				...(c.req.method === "POST"
					? { "Content-Type": "application/json" }
					: {}),
			},
			...(c.req.method === "POST" ? { body: await c.req.raw.text() } : {}),
		}),
	);
	const headers = new Headers(response.headers);
	headers.set("Cache-Control", "no-store");
	return new Response(response.body, { status: response.status, headers });
});

// Provider-backed CMS resource inspection and repair. apps/api exposes this
// through the owner-scoped, platform-admin sites MCP tools; the CMS Worker owns
// the Cloudflare credential and never accepts this endpoint publicly.
app.get("/api/internal/deployments/:slug/media", async (c) => {
	const auth = await authenticateRequest(c.req.raw, c.env);
	const slug = c.req.param("slug");
	if (!isInternalDeploymentRequestAuthorized(auth, slug)) {
		return c.json({ error: "Internal service authorization required" }, 403);
	}
	if (!c.env.CMS_DISPATCH || !c.env.CMS_INTERNAL_AUTH_TOKEN) {
		return c.json({ success: false, error: "CMS runtime unavailable" }, 503);
	}
	return c.env.CMS_DISPATCH.fetch(
		new Request(
			`${cmsPlatformHosts(c.env).tenantOrigin(slug)}/_tedix/internal/media-bucket`,
			{
				headers: {
					"X-Tedix-CMS-Internal-Auth": c.env.CMS_INTERNAL_AUTH_TOKEN,
				},
			},
		),
	);
});

app.post("/api/internal/deployments/:slug/media", async (c) => {
	const auth = await authenticateRequest(c.req.raw, c.env);
	const slug = c.req.param("slug");
	if (!isInternalDeploymentRequestAuthorized(auth, slug)) {
		return c.json({ error: "Internal service authorization required" }, 403);
	}
	const intent = c.req.header("X-Tedix-CMS-Media-Intent");
	if (intent !== "create" && intent !== "repair") {
		return c.json({ success: false, error: "CMS media intent required" }, 400);
	}
	const siteId = c.req.header("X-Tedix-CMS-Site-Id");
	if (
		!siteId ||
		!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(
			siteId,
		)
	)
		return c.json({ success: false, error: "Exact CMS site ID required" }, 400);
	if (!c.env.CMS_DISPATCH || !c.env.CMS_INTERNAL_AUTH_TOKEN) {
		return c.json({ success: false, error: "CMS runtime unavailable" }, 503);
	}
	return c.env.CMS_DISPATCH.fetch(
		new Request(
			`${cmsPlatformHosts(c.env).tenantOrigin(slug)}/_tedix/internal/media-bucket`,
			{
				method: "POST",
				headers: {
					"X-Tedix-CMS-Internal-Auth": c.env.CMS_INTERNAL_AUTH_TOKEN,
					"X-Tedix-CMS-Media-Intent": intent,
					"X-Tedix-CMS-Site-Id": siteId,
				},
			},
		),
	);
});

// Internal lifecycle endpoint. The durable receipt and paused canonical site
// authorize the exact immutable identity before any provider mutation.
app.delete("/api/internal/deployments/:slug", async (c) => {
	const auth = await authenticateRequest(c.req.raw, c.env);
	const slug = c.req.param("slug");
	if (
		!isInternalDeploymentRequestAuthorized(auth, slug) ||
		!/^[a-z][a-z0-9-]*$/.test(slug)
	) {
		return c.json({ error: "Internal service authorization required" }, 403);
	}
	const siteId = c.req.header("X-Tedix-CMS-Site-Id");
	if (
		!siteId ||
		!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(
			siteId,
		)
	)
		return c.json({ error: "Exact CMS site ID required" }, 400);
	try {
		if (
			!(await hasExactCmsDeprovisionAuthority(coreQueryDb(c.env), {
				siteId,
				slug,
			}))
		)
			return c.json({ error: "CMS deprovision authority mismatch" }, 409);
	} catch {
		return c.json({ error: "CMS deprovision authority unavailable" }, 503);
	}
	const errors: string[] = [];
	let deletedDurableObjectData = false;
	if (c.env.CMS_DISPATCH && c.env.CMS_INTERNAL_AUTH_TOKEN) {
		try {
			const response = await c.env.CMS_DISPATCH.fetch(
				new Request(
					`${cmsPlatformHosts(c.env).tenantOrigin(slug)}/_tedix/internal/database-runtime/deprovision`,
					{
						method: "DELETE",
						headers: {
							"X-Tedix-CMS-Internal-Auth": c.env.CMS_INTERNAL_AUTH_TOKEN,
							"X-Tedix-CMS-Site-Id": siteId,
						},
					},
				),
			);
			if (!response.ok)
				throw new Error(`CMS runtime returned ${response.status}`);
			deletedDurableObjectData = true;
		} catch (error) {
			errors.push(
				`CMS Durable Object: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	} else {
		errors.push(
			"CMS Durable Object: runtime binding or internal token missing",
		);
	}

	const result = await deprovisionCms(
		{ bundlesBucket: c.env.BUNDLES_BUCKET, platformDb: coreQueryDb(c.env) },
		slug,
		async () => {
			if (!c.env.CMS_DISPATCH || !c.env.CMS_INTERNAL_AUTH_TOKEN)
				throw new Error("CMS runtime binding or internal token missing");
			const response = await c.env.CMS_DISPATCH.fetch(
				new Request(
					`${cmsPlatformHosts(c.env).tenantOrigin(slug)}/_tedix/internal/media-bucket`,
					{
						method: "DELETE",
						headers: {
							"X-Tedix-CMS-Internal-Auth": c.env.CMS_INTERNAL_AUTH_TOKEN,
							"X-Tedix-CMS-Site-Id": siteId,
						},
					},
				),
			);
			const data = (await response.json()) as {
				success?: boolean;
				deleted?: boolean;
				error?: string;
			};
			if (!response.ok || !data.success || !data.deleted)
				throw new Error(
					data.error ?? `CMS media cleanup returned ${response.status}`,
				);
			return true;
		},
	);
	errors.push(...result.errors);
	let deletedSiteBuilderObjects = 0;
	let deletedSandbox = false;
	try {
		deletedSiteBuilderObjects = await purgeSiteBuilderObjects(
			c.env.SITE_BUILDER_STORAGE,
			slug,
			siteId,
		);
	} catch (error) {
		errors.push(
			`Site Builder storage: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	try {
		await getSiteBuilderSandbox(c.env, slug).destroy();
		deletedSandbox = true;
	} catch (error) {
		errors.push(
			`Site Builder sandbox: ${error instanceof Error ? error.message : String(error)}`,
		);
	}

	return c.json({
		success: errors.length === 0,
		slug,
		deletedDurableObjectData,
		deletedMediaBucket: result.deletedR2,
		deletedBundles: result.deletedBundles,
		deletedSiteBuilderObjects,
		deletedSandbox,
		errors,
	});
});

// =============================================================================
// Preview proxy — /preview/:orgSlug/* → container port 4321
// =============================================================================

app.all("/preview/:orgSlug/*", async (c) => {
	const auth = await authenticateRequest(c.req.raw, c.env);
	if (!auth.authenticated) {
		return c.json({ error: auth.error ?? "Unauthorized" }, auth.status ?? 401);
	}

	const orgSlug = c.req.param("orgSlug");
	if (!(await isAuthAuthorizedForOrg(auth, orgSlug, c.env))) {
		return c.json({ error: "Organization access denied for preview" }, 403);
	}

	const sandbox = getSiteBuilderSandbox(c.env, orgSlug);

	const url = new URL(c.req.url);
	const proxyPath = url.pathname.replace(`/preview/${orgSlug}`, "") || "/";
	const proxyUrl = new URL(proxyPath, "http://container");
	proxyUrl.search = url.search;

	const headers = previewContainerHeaders(
		c.req.raw.headers,
		auth.forwardedAuth,
	);

	return sandbox.containerFetch(
		proxyUrl.toString(),
		{
			method: c.req.method,
			headers: Object.fromEntries(headers),
			body:
				c.req.method !== "GET" && c.req.method !== "HEAD"
					? c.req.raw.body
					: undefined,
		},
		4321,
	);
});

export default app;
