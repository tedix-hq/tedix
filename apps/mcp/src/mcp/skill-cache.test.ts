import { describe, expect, it, vi } from "vite-plus/test";
import type { ApiClient } from "../lib/api-client";
import {
	getCachedSkillSummaries,
	getCachedSkillSummariesForApps,
} from "./skill-cache";

/**
 * Regression: the skill-summary cache must be org-partitioned. Shared base
 * apps (one appId aggregated by many orgs) previously collided on an
 * (appId, tediId) key, serving one org's listByApp result to another org's
 * tool enrichment from the cache.
 */

function stubApiClient(summariesByCall: { id: string; title: string }[]) {
	return {
		skills: {
			listByApp: async () => ({
				summaries: summariesByCall.map((s) => ({
					...s,
					successCount: 0,
					revision: 1,
				})),
			}),
		},
	} as unknown as ApiClient;
}

describe("getCachedSkillSummaries org partitioning", () => {
	it("does not serve one org's cached summaries to another org for the same appId", async () => {
		const sharedAppId = "00000000-0000-4000-8000-00000000shared";

		const orgASkills = [{ id: "skill-a", title: "Org A Procedure" }];
		const orgBSkills = [{ id: "skill-b", title: "Org B Procedure" }];

		const first = await getCachedSkillSummaries({
			apiClient: stubApiClient(orgASkills),
			appId: sharedAppId,
			orgId: "org-a",
		});
		expect(first.map((s) => s.id)).toEqual(["skill-a"]);

		// Same appId, different org — a colliding key would return org A's
		// cached rows without ever consulting org B's apiClient.
		const second = await getCachedSkillSummaries({
			apiClient: stubApiClient(orgBSkills),
			appId: sharedAppId,
			orgId: "org-b",
		});
		expect(second.map((s) => s.id)).toEqual(["skill-b"]);
	});
});

it("fetches a cold batch directly and reuses the in-memory summaries in either app order", async () => {
	const match = vi.fn();
	const put = vi.fn();
	const listSummariesByApps = vi.fn(async () => ({
		summariesByApp: {
			"app-a": [
				{
					id: "skill-a",
					title: "Café guide",
					description: "Fallback guidance",
					toolIds: ["tool-a"],
					tags: ["unused"],
					revision: 1,
				},
			],
			"app-b": [],
		},
	}));
	const input = {
		apiClient: { skills: { listSummariesByApps } } as unknown as ApiClient,
		appIds: ["app-a", "app-b"],
		orgId: crypto.randomUUID(),
	};
	vi.stubGlobal("caches", { default: { match, put } });
	const info = vi.spyOn(console, "info").mockImplementation(() => {});
	try {
		const cold = await getCachedSkillSummariesForApps(input);
		expect(cold.get("app-a")).toEqual([
			{
				id: "skill-a",
				title: "Café guide",
				summary: "Fallback guidance",
				toolIds: ["tool-a"],
			},
		]);
		expect(cold.get("app-b")).toEqual([]);
		const hit = await getCachedSkillSummariesForApps({
			...input,
			appIds: ["app-b", "app-a"],
		});
		expect(hit).toEqual(cold);
		expect(listSummariesByApps).toHaveBeenCalledTimes(1);
		expect(match).not.toHaveBeenCalled();
		expect(put).not.toHaveBeenCalled();
		expect(info).toHaveBeenCalledExactlyOnceWith({
			component: "mcp.skill_cache",
			message: "Measured skill cache payload",
			event: "skill_cache.payload_measured",
			organizationId: input.orgId,
			appCount: 2,
			payloadBytes: new TextEncoder().encode(
				JSON.stringify(Object.fromEntries(cold)),
			).byteLength,
		});
	} finally {
		info.mockRestore();
		vi.unstubAllGlobals();
	}
});
