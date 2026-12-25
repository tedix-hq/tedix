import { expect, it, vi } from "vite-plus/test";
import type { ApiClient } from "../lib/api-client";
import { PRE_TOOL_DEADLINE_MS, requestPhaseTimings } from "./phase-timings";
import {
	getCachedSkillSummaries,
	getCachedSkillSummariesForApps,
	SKILL_SUMMARY_PRE_TOOL_WAIT_MS,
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

it("starts a tool call without slow summaries, then serves and refreshes them", async () => {
	vi.useFakeTimers();
	try {
		const response = (id: string) => ({
			summariesByApp: { app: [{ id, title: "Guide" }] },
		});
		const slow = Promise.withResolvers<ReturnType<typeof response>>();
		const listSummariesByApps = vi
			.fn()
			.mockReturnValueOnce(slow.promise)
			.mockResolvedValueOnce(response("second"))
			.mockRejectedValueOnce(new Error("unavailable"));
		const orgId = crypto.randomUUID();
		const call = () => {
			const tasks: Promise<unknown>[] = [];
			const ctx = { waitUntil: (task: Promise<unknown>) => tasks.push(task) };
			requestPhaseTimings(ctx).armPreToolDeadline(PRE_TOOL_DEADLINE_MS);
			const ids = getCachedSkillSummariesForApps({
				apiClient: { skills: { listSummariesByApps } } as unknown as ApiClient,
				appIds: ["app"],
				orgId,
				ctx,
			}).then((byApp) => byApp.get("app")?.map(({ id }) => id));
			return { ids, settle: () => Promise.all(tasks) };
		};

		const cold = call();
		await vi.advanceTimersByTimeAsync(SKILL_SUMMARY_PRE_TOOL_WAIT_MS);
		await expect(cold.ids).resolves.toEqual([]);
		slow.resolve(response("first"));
		await cold.settle();

		await vi.advanceTimersByTimeAsync(6 * 60_000);
		const expired = call();
		await expect(expired.ids).resolves.toEqual(["first"]);
		await expired.settle();
		await expect(call().ids).resolves.toEqual(["second"]);

		// A failed refresh keeps the last summaries.
		vi.spyOn(console, "warn").mockImplementation(() => {});
		await vi.advanceTimersByTimeAsync(6 * 60_000);
		await call().settle();
		await expect(call().ids).resolves.toEqual(["second"]);
		expect(listSummariesByApps).toHaveBeenCalledTimes(3);
	} finally {
		vi.restoreAllMocks();
		vi.useRealTimers();
	}
});
