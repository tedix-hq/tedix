import { isProtectedResourcePath } from "@tedix/mcp-shared/well-known";
import { extractAppFromHostname } from "./hostname";
import { mcpPlatformHosts } from "./platform-hosts";
import { upstreamUnavailableResponse } from "./upstream";
import { lookupAppByHostname } from "./well-known-app";
import { handleOAuthMetadata } from "./well-known-oauth";
import { handlePublicSkillIndex } from "./well-known-skill-index";

/**
 * Handle .well-known routes for domain verification and OAuth
 */
export async function handleWellKnown(
	url: URL,
	hostname: string,
	env: CloudflareEnv,
	ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<Response | null> {
	const path = url.pathname;

	if (path === "/.well-known/openai-apps-challenge") {
		return handleOpenAIChallenge(hostname, env, ctx);
	}

	if (path === "/.well-known/agent-skills/index.json") {
		return handlePublicSkillIndex(hostname, env, undefined, ctx);
	}
	const skillPath = path.match(
		/^\/\.well-known\/agent-skills\/([^/]+)\/SKILL\.md$/,
	);
	if (skillPath) {
		try {
			return handlePublicSkillIndex(
				hostname,
				env,
				decodeURIComponent(skillPath[1]!),
				ctx,
			);
		} catch (error) {
			if (!(error instanceof URIError)) throw error;
			return new Response(null, { status: 404 });
		}
	}

	// RFC 9728: clients derive the metadata URL by inserting /.well-known/oauth-protected-resource
	// between the host and the resource path. For /mcp this becomes /.well-known/oauth-protected-resource/mcp.
	if (isProtectedResourcePath(path)) {
		return handleOAuthMetadata(hostname, env, ctx);
	}

	return null;
}

async function handleOpenAIChallenge(
	hostname: string,
	env: CloudflareEnv,
	ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<Response> {
	const hostnameInfo = extractAppFromHostname(hostname, env);
	const { app, challengeToken, upstreamUnavailable } =
		await lookupAppByHostname(hostnameInfo, hostname, env, ctx);

	// A transient apps/api outage must not look like a permanently-absent app:
	// return 503 + Retry-After so the verifier retries instead of treating the
	// (real) app as not found.
	if (!app && upstreamUnavailable) {
		return upstreamUnavailableResponse();
	}

	// Explicit no-store on every negative/error branch below: none of these are
	// safe to let the Workers Cache tier (wrangler.jsonc `cache.enabled`) retain
	// — a not-yet-provisioned app, or a not-yet-configured challenge token, can
	// become valid moments later and must never serve a stale negative.
	if (hostnameInfo.type === "base_domain" && !app) {
		return new Response(
			`App subdomain required. Use {app}.${mcpPlatformHosts(env).mcpHostSuffix} format.`,
			{ status: 400, headers: { "Cache-Control": "private, no-store" } },
		);
	}

	if (!app) {
		return new Response("App not found", {
			status: 404,
			headers: { "Cache-Control": "private, no-store" },
		});
	}

	if (!challengeToken) {
		return new Response("Challenge token not configured", {
			status: 404,
			headers: { "Cache-Control": "private, no-store" },
		});
	}

	// Cacheable: unauthenticated, identical for every caller of this app (the
	// OpenAI Apps SDK domain-verification crawler), varies only by hostname —
	// already captured by the Workers Cache key (entrypoint + URL). Tagged so a
	// future `ctx.cache.purge({ tags: ["app:{app.id}"] })` can evict it the
	// moment `apps.openaiChallengeToken` changes (today: no apps/api mutation
	// endpoint writes this field yet — see `apps/api/src/rpc/routers/apps.ts`;
	// wire the purge there once one exists).
	return new Response(challengeToken, {
		headers: {
			"Content-Type": "text/plain",
			"Cache-Control": "public, max-age=300",
			"Cache-Tag": `app:${app.id}`,
		},
	});
}
