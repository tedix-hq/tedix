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
 * tool enrichment from L1/L2.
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

it("reuses one compact durable entry for a cold batch in either app order", async () => {
	const durable = new Map<string, Response>();
	const match = vi.fn(async (request: Request) =>
		durable.get(request.url)?.clone(),
	);
	const put = vi.fn(async (request: Request, response: Response) => {
		durable.set(request.url, response);
	});
	const listSummariesByApps = vi.fn(async () => ({
		summariesByApp: {
			"app-a": [
				{
					id: "skill-a",
					title: "Skill A",
					description: "Fallback guidance",
					toolIds: ["tool-a"],
					tags: ["unused"],
					revision: 1,
				},
			],
		},
	}));
	const input = {
		apiClient: { skills: { listSummariesByApps } } as unknown as ApiClient,
		appIds: ["app-a", "app-b"],
		orgId: crypto.randomUUID(),
	};
	vi.stubGlobal("caches", { default: { match, put } });
	const now = Date.now();
	const clock = vi.spyOn(Date, "now").mockReturnValue(now);
	try {
		await getCachedSkillSummariesForApps(input);
		expect(put).toHaveBeenCalledTimes(1);

		// Expire the isolate-local entries and leave the colo entry available.
		clock.mockReturnValue(now + 300_001);
		const hit = await getCachedSkillSummariesForApps({
			...input,
			appIds: ["app-b", "app-a"],
		});
		expect(match).toHaveBeenCalledTimes(2);
		expect(listSummariesByApps).toHaveBeenCalledTimes(1);
		expect(hit.get("app-a")).toEqual([
			{
				id: "skill-a",
				title: "Skill A",
				summary: "Fallback guidance",
				toolIds: ["tool-a"],
			},
		]);
		expect(hit.get("app-b")).toEqual([]);
	} finally {
		clock.mockRestore();
		vi.unstubAllGlobals();
	}
});
