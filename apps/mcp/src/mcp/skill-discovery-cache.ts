import type { ApiClient } from "../lib/api-client";
import { setBoundedExpiringCacheEntry } from "../lib/bounded-cache";
import { createMcpLogger } from "../log";
import {
	CACHE_TIER_BUDGET_MS,
	withCacheReadBudget,
	withStepBudget,
} from "../lib/step-budget";

type SkillPage = Awaited<ReturnType<ApiClient["skills"]["listByOrg"]>>;
const log = createMcpLogger("mcp.skill_discovery_cache");
const TTL_MS = 60_000;
const LOAD_BUDGET_MS = 2_500;
const GENERATION_TTL_MS = 5_000;
const MAX_ORGS = 300;
const entries = new Map<
	string,
	{
		generation: string;
		expiresAt: number;
		value: Promise<SkillPage>;
	}
>();
const generations = new Map<
	string,
	{
		expiresAt: number;
		value: Promise<string>;
	}
>();

function markerKey(orgId: string): string {
	return `skill-discovery/v1/${encodeURIComponent(orgId)}`;
}

async function generationFor(
	env: CloudflareEnv,
	orgId: string,
	ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<string> {
	const cached = generations.get(orgId);
	if (cached && cached.expiresAt > Date.now()) return cached.value;
	if (!env.AGGREGATE_CACHE) return "local";
	const bucket = env.AGGREGATE_CACHE;
	const value = withCacheReadBudget(
		"skill_discovery_generation_read",
		async () => {
			const marker = await bucket.head(markerKey(orgId));
			return marker?.etag ?? "initial";
		},
		undefined,
		undefined,
		ctx,
	);
	const entry = { value, expiresAt: Date.now() + GENERATION_TTL_MS };
	setBoundedExpiringCacheEntry(generations, orgId, entry, MAX_ORGS);
	try {
		return await value;
	} catch (error) {
		if (generations.get(orgId) === entry) generations.delete(orgId);
		throw error;
	}
}

/** Shared org-visible rows only. Authorization and tool projections stay request-local. */
export async function getCachedOrgSkillDiscovery(input: {
	apiClient: ApiClient;
	orgId: string | undefined;
	env: CloudflareEnv;
	ctx?: Pick<ExecutionContext, "waitUntil">;
}): Promise<SkillPage> {
	const load = () =>
		withStepBudget(
			"skill_discovery_load",
			LOAD_BUDGET_MS,
			input.apiClient.skills.listByOrg({
				visibility: "org",
				summary: true,
				excludeDrafts: true,
				limit: 200,
			}),
			input.orgId,
		);
	// An unresolved identity must never populate a shared organization bucket.
	if (!input.orgId) return load();
	let generation: string;
	try {
		generation = await generationFor(input.env, input.orgId, input.ctx);
	} catch (error) {
		// An unavailable invalidation fence cannot authorize a cache hit. Log the
		// class only: storage errors can echo keys or request details.
		log.warn("Skill discovery generation unavailable", {
			event: "skill_discovery.generation_unavailable",
			organizationId: input.orgId,
			errorClass:
				error instanceof Error ? error.constructor.name : typeof error,
			outcome: "unavailable",
		});
		return load();
	}
	const orgId = input.orgId;
	const cached = entries.get(orgId);
	if (
		cached &&
		cached.generation === generation &&
		cached.expiresAt > Date.now()
	)
		return cached.value;
	const entry = { generation, expiresAt: Date.now() + TTL_MS, value: load() };
	setBoundedExpiringCacheEntry(entries, orgId, entry, MAX_ORGS);
	try {
		return await entry.value;
	} catch (error) {
		if (entries.get(orgId) === entry) entries.delete(orgId);
		throw error;
	}
}

/** R2 reaches every isolate; readers observe skill writes within five seconds. */
export async function invalidateOrgSkillDiscovery(
	env: CloudflareEnv,
	orgId: string,
): Promise<void> {
	let generation = "local";
	if (env.AGGREGATE_CACHE) {
		// Keep unique marker bodies for older workers still reading the body.
		const marker = await withStepBudget(
			"skill_discovery_generation_write",
			CACHE_TIER_BUDGET_MS,
			env.AGGREGATE_CACHE.put(markerKey(orgId), crypto.randomUUID()),
		);
		if (!marker) throw new Error("Skill discovery generation was not written");
		generation = marker.etag;
	}
	entries.delete(orgId);
	setBoundedExpiringCacheEntry(
		generations,
		orgId,
		{
			value: Promise.resolve(generation),
			expiresAt: Date.now() + GENERATION_TTL_MS,
		},
		MAX_ORGS,
	);
}
