import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { ApiClient } from "../lib/api-client";
import type { ServerContext } from "./server-context";
import { __resetSkillSnapshotCache } from "./skill-snapshot-cache";
import { loadCachedSkillSnapshot } from "./skill-registration-snapshot";

afterEach(() => {
	__resetSkillSnapshotCache();
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

function makeAgent(opts: {
	listByApp: (input: unknown) => Promise<{ skills: unknown[] }>;
	tediId?: string;
	orgId?: string;
	appId?: string;
	gitSha?: string;
}): ServerContext {
	return {
		appId: opts.appId ?? "app-1",
		appSlug: "app-1",
		appMetadata: { mcpConfig: {} },
		callerIdentity: {
			organizationId: opts.orgId ?? "org-1",
			tediId: opts.tediId,
		},
		apiClient: {
			skills: {
				listByApp: opts.listByApp,
				listByOrg: async () => ({ entries: [] }),
			},
		} as unknown as ApiClient,
		env: { GIT_SHA: opts.gitSha ?? "test-sha" },
		ctx: {
			waitUntil: (p: Promise<unknown>) => {
				void p.catch(() => {});
			},
		},
		loadedTools: new Map(),
	} as unknown as ServerContext;
}

describe("loadCachedSkillSnapshot", () => {
	it("does NOT share a snapshot across tedis (personalized skills)", async () => {
		vi.stubGlobal("caches", undefined);
		let calls = 0;
		const listByApp = async (input: unknown) => {
			calls++;
			const tediId = (input as { tediId?: string }).tediId;
			return {
				skills: [
					{
						id: `skill-${tediId}`,
						title: tediId,
						content: "b",
						successCount: 0,
						revision: 1,
					},
				],
			};
		};

		const a = await loadCachedSkillSnapshot(
			makeAgent({ listByApp, tediId: "tedi-a", gitSha: "sha-part" }),
		);
		const b = await loadCachedSkillSnapshot(
			makeAgent({ listByApp, tediId: "tedi-b", gitSha: "sha-part" }),
		);
		expect(calls).toBe(2); // distinct keys → distinct live fetches
		expect([...a.keys()]).toEqual(["skill-tedi-a"]);
		expect([...b.keys()]).toEqual(["skill-tedi-b"]);
	});

	it("keeps the previous snapshot when a stale refresh cannot load app skills", async () => {
		vi.useFakeTimers();
		const put = vi.fn(async () => {});
		vi.stubGlobal("caches", { default: { match: async () => undefined, put } });
		const listByApp = vi
			.fn()
			.mockResolvedValueOnce({
				skills: [
					{
						id: "skill-1",
						title: "App skill",
						content: "Saved skill content",
						successCount: 0,
						revision: 1,
					},
				],
			})
			.mockRejectedValueOnce(new Error("apps/api unavailable"))
			.mockRejectedValueOnce(new Error("apps/api unavailable"))
			.mockResolvedValue({ skills: [] });
		const agent = makeAgent({ listByApp });
		const waitUntil = vi.spyOn(agent.ctx, "waitUntil");
		const original = await loadCachedSkillSnapshot(agent);
		expect(original.has("skill-1")).toBe(true);

		await vi.advanceTimersByTimeAsync(120_000);
		expect(await loadCachedSkillSnapshot(agent)).toEqual(original);
		await vi.advanceTimersByTimeAsync(1_000);
		await waitUntil.mock.calls[0]?.[0];
		expect(listByApp).toHaveBeenCalledTimes(3);
		expect(put).toHaveBeenCalledTimes(1);

		expect(await loadCachedSkillSnapshot(agent)).toEqual(original);
		await waitUntil.mock.calls[1]?.[0];
		expect((await loadCachedSkillSnapshot(agent)).size).toBe(0);
	});
});
