import type { SkillEntry } from "@tedix/api-contract/schemas/cognitive";
import { getApiClient } from "./lib/api-client";
import { createMcpLogger } from "./log";
import {
	renderSkillIndexEntry,
	renderSkillMarkdown,
	type SkillDocumentEntry,
} from "./mcp/skill-document";
import { mcpPlatformHosts } from "./platform-hosts";
import {
	isRetryableUpstreamError,
	upstreamUnavailableResponse,
} from "./upstream";
import { resolveAppMcpConfig } from "./well-known-app";

const log = createMcpLogger("mcp.well_known");

function toSkillDocumentEntry(skill: SkillEntry): SkillDocumentEntry {
	return {
		id: skill.id,
		title: skill.title,
		slug: skill.slug ?? null,
		summary: skill.summary ?? null,
		description: skill.description ?? null,
		content: skill.content,
		files: skill.files ?? null,
		tags: skill.tags ?? null,
		toolIds: skill.toolIds ?? null,
		successCount: skill.successCount,
		revision: skill.revision,
		appId: skill.appId ?? null,
		audience: skill.audience ?? null,
		r2Path: skill.r2Path ?? null,
		updatedAt: skill.updatedAt ?? null,
		createdAt: skill.createdAt ?? null,
		source: "d1",
	};
}

export async function handlePublicSkillIndex(
	hostname: string,
	env: CloudflareEnv,
	skillSlug?: string,
	ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<Response> {
	const { hostnameInfo, app, mcpConfig, tools, upstreamUnavailable } =
		await resolveAppMcpConfig(hostname, env, ctx);
	if (upstreamUnavailable) return upstreamUnavailableResponse();

	if (hostnameInfo.type === "base_domain" && !app) {
		return new Response(
			JSON.stringify({
				error: "App subdomain required",
				message: `Use {app}.${mcpPlatformHosts(env).mcpHostSuffix} format for skill discovery.`,
			}),
			{
				status: 400,
				headers: {
					"Content-Type": "application/json",
					"Cache-Control": "private, no-store",
				},
			},
		);
	}
	if (!app) {
		return new Response(JSON.stringify({ error: "not_found" }), {
			status: 404,
			headers: {
				"Content-Type": "application/json",
				"Cache-Control": "private, no-store",
			},
		});
	}

	const allowlist = new Set(mcpConfig?.publicSkillSlugs ?? []);
	let skills: SkillEntry[] = [];
	if (allowlist.size > 0) {
		if (!app.organizationId) {
			log.error("Resolved app without an organization boundary", {
				event: "well_known.organization_missing",
				appId: app.id,
				outcome: "misconfigured",
			});
			return upstreamUnavailableResponse();
		}
		try {
			const client = getApiClient({
				serviceFetch: env.API_SERVICE,
				orgId: app.organizationId,
			});
			const result = await client.skills.listByApp({
				appId: app.id,
				slugs: [...allowlist],
				limit: allowlist.size,
			});
			skills = result.skills.filter(
				(skill) =>
					skill.appId === app.id &&
					skill.tediId == null &&
					skill.visibility !== "private" &&
					skill.lifecycleState !== "draft" &&
					skill.lifecycleState !== "archived" &&
					Boolean(skill.slug && allowlist.has(skill.slug)),
			);
		} catch (error) {
			log.error("Failed to load public skill index", {
				event: "well_known.skill_index_failed",
				appId: app.id,
				error,
				outcome: "unavailable",
			});
			if (isRetryableUpstreamError(error)) return upstreamUnavailableResponse();
			return new Response(JSON.stringify({ error: "upstream_error" }), {
				status: 502,
				headers: {
					"Content-Type": "application/json",
					"Cache-Control": "private, no-store",
				},
			});
		}
	}

	const uuidToToolId = new Map(tools.map((tool) => [tool.id, tool.toolId]));
	if (skillSlug !== undefined) {
		const skill = skills.find((entry) => entry.slug === skillSlug);
		return new Response(
			skill
				? renderSkillMarkdown(
						toSkillDocumentEntry(skill),
						app.slug,
						uuidToToolId,
					)
				: null,
			{
				status: skill ? 200 : 404,
				headers: {
					"Content-Type": "text/markdown; charset=utf-8",
					"Cache-Control": "private, no-store",
				},
			},
		);
	}
	const manifests = await Promise.all(
		skills
			.sort((a, b) => (a.slug ?? a.id).localeCompare(b.slug ?? b.id))
			.map((skill) =>
				renderSkillIndexEntry(
					toSkillDocumentEntry(skill),
					app.slug,
					uuidToToolId,
				),
			),
	);
	const entries = manifests.map((entry) => ({
		type: "skill-md",
		name: entry.frontmatter.name,
		description: entry.frontmatter.description,
		url: `https://${hostname}/.well-known/agent-skills/${encodeURIComponent(String(entry.frontmatter.name))}/SKILL.md`,
		frontmatter: entry.frontmatter,
		digest: Array.isArray(entry.resources)
			? entry.resources.find((resource) => resource.uri === entry.uri)?.digest
			: undefined,
	}));
	return new Response(
		JSON.stringify(
			{
				$schema: "https://schemas.agentskills.io/discovery/0.2.0/schema.json",
				skills: entries,
			},
			null,
			2,
		),
		{
			headers: {
				"Content-Type": "application/json",
				// The Worker cache key is not proven to partition tenant hosts.
				// Keep this public document uncached to make cross-host leakage impossible.
				"Cache-Control": "private, no-store",
			},
		},
	);
}
