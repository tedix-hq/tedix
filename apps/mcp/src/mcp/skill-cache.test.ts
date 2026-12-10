import { describe, expect, it } from "vite-plus/test";
import type { ApiClient } from "../lib/api-client";
import { StepBudgetExceededError } from "../lib/step-budget";
import {
	__resetSkillSummaryBreaker,
	getCachedSkillSummaries,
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
