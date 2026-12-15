/**
 * Server instructions: tenant config plus the skill catalog, cached per
 * (org, app, tedi, connection).
 *
 * @module @tedix/mcp/mcp/server-instructions
 */
import { setBoundedCacheEntry } from "../lib/bounded-cache";
import type { ApiClient } from "../lib/api-client";
import {
	capServerInstructions,
	codeModeInstructionParts,
	MAX_SERVER_INSTRUCTIONS_CHARS,
} from "./codemode-guidance";
import type { CallerIdentity } from "./caller-identity";
import type { CachedAppData } from "./app-context-cache";
import {
	getCachedSkillSummaries,
	getCachedSkillSummariesForApps,
} from "./skill-cache";

/** Max skills to include in instruction catalog */
const MAX_SKILL_SUMMARIES = 50;
const CACHE_TTL_MS = 60_000;
const MAX_INSTRUCTIONS_CACHE_ENTRIES = 500;

interface CachedInstructions {
	instructions: string | undefined;
	cachedAt: number;
}

const instructionsCache = new Map<string, CachedInstructions>();

function cacheInstructions(key: string, value: CachedInstructions): void {
	setBoundedCacheEntry(
		instructionsCache,
		key,
		value,
		MAX_INSTRUCTIONS_CACHE_ENTRIES,
	);
}

/**
 * Build server instructions from config + skill catalog.
 * Results are cached per (org, app, tedi) for CACHE_TTL_MS (60s) to avoid a
 * live API call on every MCP initialize handshake. The org must be in the key:
 * skill lookups are org-scoped and shared base apps serve many orgs, so an
 * appId-only key would leak one org's skill names into another org's
 * server instructions.
 */
export async function buildServerInstructions(
	cachedData: CachedAppData,
	apiClient: ApiClient,
	callerIdentity: CallerIdentity | undefined,
	connectionAppSlug: string,
): Promise<string | undefined> {
	const appId = cachedData.app.id;
	const orgId = cachedData.organizationId;
	const defaultOrganization =
		callerIdentity?.connectDefaultOrganization?.gatewaySlug;
	const instructionsCacheKey = `${orgId ?? "no-org"}:${appId}:${callerIdentity?.tediId ?? ""}:${connectionAppSlug}:${defaultOrganization ?? ""}`;

	// Cache hit — return early without any API call
	const cached = instructionsCache.get(instructionsCacheKey);
	if (cached && Date.now() - cached.cachedAt < CACHE_TTL_MS) {
		return cached.instructions;
	}

	const mcpConfig = cachedData.metadata?.mcpConfig;
	// Platform guidance comes first so the budget cap trims tenant text and the
	// skill list, never the Code Mode line.
	const parts: string[] =
		mcpConfig?.codeMode === true
			? codeModeInstructionParts(connectionAppSlug, defaultOrganization)
			: [];

	if (mcpConfig?.serverInstructions) {
		parts.push(mcpConfig.serverInstructions);
	}

	const autoAppend = mcpConfig?.autoAppendSkillInstructions !== false;
	if (autoAppend && appId) {
		try {
			const summaries = await getCachedSkillSummaries({
				apiClient,
				appId,
				orgId,
				tediId: callerIdentity?.tediId,
				limit: MAX_SKILL_SUMMARIES,
			});

			if (summaries.length > 0) {
				const names = summaries
					.map((s) => s.slug ?? s.title ?? s.id)
					.join(", ");
				const discovery =
					mcpConfig?.codeMode === true
						? "Find skills with `discover.search` in Code Mode and follow each result's load expression."
						: "Use `list_skills` to discover available skills and `read_skill` to load full procedures.";
				parts.push(
					`Skills (${summaries.length}): ${names}. ${discovery} They are also \`skill://{name}/SKILL.md\` resources.`,
				);
			}

			// Aggregated app skill discovery — lightweight hint for cross-app skill awareness.
			// Collects unique _sourceAppId values from tools and checks each for skills.
			// Only emits a one-liner so bootstrap awareness doesn't become a context bomb.
			const sourceAppIds = new Set<string>();
			for (const tool of cachedData.tools) {
				const config = tool.config as Record<string, unknown> | null;
				const sourceAppId = config?._sourceAppId as string | undefined;
				if (sourceAppId && sourceAppId !== appId) {
					sourceAppIds.add(sourceAppId);
				}
			}

			if (sourceAppIds.size > 0) {
				// One batched call, not one per app. A cold apps/api invocation costs
				// seconds of CPU because the `worker-app` graph is evaluated per
				// isolate, so a per-app fan-out meant one cold isolate per app per
				// rebuild; batching collapses that to one.
				const summariesByApp = await getCachedSkillSummariesForApps({
					apiClient,
					appIds: Array.from(sourceAppIds),
					orgId,
					tediId: callerIdentity?.tediId,
					limit: MAX_SKILL_SUMMARIES,
				});
				const appSkillCounts = Array.from(sourceAppIds).map((srcAppId) => {
					const count = (summariesByApp.get(srcAppId) ?? []).length;
					if (count === 0) return null;
					// Find a representative tool name for this source app
					const sampleTool = cachedData.tools.find(
						(t) =>
							(t.config as Record<string, unknown> | null)?._sourceAppId ===
							srcAppId,
					);
					const prefix =
						sampleTool?.toolId?.split("__")[0] ?? srcAppId.slice(0, 8);
					return { prefix, count };
				});

				const withSkills = appSkillCounts.filter(
					(x): x is { prefix: string; count: number } => x !== null,
				);
				if (withSkills.length > 0) {
					const appList = withSkills
						.map((a) => `${a.prefix} (${a.count})`)
						.join(", ");
					parts.push(
						`Aggregated apps with skills: ${appList}. Tool descriptions include \`📋 Skills\` pointers — use \`read_skill({ skillId })\` where available, or \`mcp_read_resource\` for skill:// resources.`,
					);
				}
			}
		} catch (error) {
			console.warn(
				"[MCP] Failed to load skill summaries for instructions:",
				error instanceof Error ? error.message : error,
			);
		}
	}

	const { instructions, truncated } = capServerInstructions(
		parts,
		mcpConfig?.codeMode === true
			? "find skills with `discover.search`"
			: "use `list_skills` for full catalog",
	);
	if (truncated)
		console.warn(
			`[MCP] Server instructions truncated to ${MAX_SERVER_INSTRUCTIONS_CHARS} chars`,
		);

	cacheInstructions(instructionsCacheKey, {
		instructions,
		cachedAt: Date.now(),
	});
	return instructions;
}
