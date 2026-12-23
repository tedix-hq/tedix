import { expect, it, vi } from "vite-plus/test";
import type { ApiClient } from "../lib/api-client";
import {
	getCachedSkillSummaries,
	getCachedSkillSummariesForApps,
} from "./skill-cache";

it("keeps a shared app's cached summaries separate across organizations", async () => {
	const appId = crypto.randomUUID();
	async function skillIds(orgId: string, id: string) {
		const listByApp = async () => ({ summaries: [{ id, title: "Guide" }] });
		const summaries = await getCachedSkillSummaries({
			apiClient: { skills: { listByApp } } as unknown as ApiClient,
			appId,
			orgId,
		});
		return summaries.map((skill) => skill.id);
	}

	expect(await skillIds("org-a", "skill-a")).toEqual(["skill-a"]);
	expect(await skillIds("org-b", "skill-b")).toEqual(["skill-b"]);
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
		expect(info).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				event: "skill_cache.payload_measured",
				organizationId: input.orgId,
				payloadBytes: new TextEncoder().encode(
					JSON.stringify(Object.fromEntries(cold)),
				).byteLength,
			}),
		);
	} finally {
		info.mockRestore();
		vi.unstubAllGlobals();
	}
});
