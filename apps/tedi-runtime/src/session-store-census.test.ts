import { expect, it, vi } from "vite-plus/test";
import { handleSessionStoreCensus } from "./session-store-census";
import { handleWorkspaceStoreCensus } from "./workspace-store-census";

function census(headers: Record<string, string>) {
	const opened: string[] = [];
	const env = {
		SECRETS_MASTER_KEY: "key",
		TEDI_AGENT: {
			idFromName: (name: string) => `id:${name}`,
			getByName: (name: string) => {
				opened.push(name);
				return {
					readSessionStore: async () => {
						const shapes = {
							guestRemindersWithoutOwner: 0,
							subAgentRowsNotPathV2: 0,
							outboxEntriesWithoutClass: 0,
							pendingDailyEntries: 1,
							legacyPendingPush: 0,
							runtimeAdmissionPredatesChain: 0,
						};
						if (name === "broken") throw new Error("unavailable");
						const owner = { tediId: "tedi-a", orgId: "org-a" };
						return name === "older"
							? { state: "predates_chain", entries: 3, owner, shapes }
							: { state: "current", entries: 2, owner, shapes };
					},
				};
			},
		},
	} as unknown as Cloudflare.Env;
	const request = new Request(
		"https://t.test/__internal/session-store/census",
		{
			method: "POST",
			headers,
			body: JSON.stringify({
				storedIds: [
					"id:reused",
					"id:older",
					"id:broken",
					"id:gone",
					"id:before-rebind",
					"id:nobody",
				],
				live: ["reused", "older", "broken", "never-started"],
				neverUsed: ["never-started"],
				retired: ["reused", "gone"],
				former: ["reused", "before-rebind", "never-stored"],
				owners: {
					reused: { tediId: "tedi-b", orgId: "org-a" },
					older: { tediId: "tedi-a", orgId: "org-b" },
				},
			}),
		},
	);
	return { opened, response: handleSessionStoreCensus(request, env) };
}

it("puts every stored object in one group and opens only live tedis' stores", async () => {
	vi.spyOn(console, "warn").mockImplementation(() => {});
	const { opened, response } = census({
		"X-Service-Binding": "true",
		"X-Tedix-Admin-Token": "key",
	});
	expect(await (await response).json()).toStrictEqual({
		ok: true,
		counts: {
			storedObjects: 6,
			liveStores: 3,
			retiredStores: 1,
			formerNameStores: 1,
			unmatchedStores: 1,
			liveTedisWithoutStore: 1,
			liveTedisNeverUsedWithoutStore: 1,
			retiredTedisWithoutStore: 1,
			liveWithoutSessionTable: 0,
			liveCurrent: 1,
			livePredatingChain: 1,
			liveUnavailable: 1,
			liveSessionEntries: 5,
			liveOwnerMatches: 0,
			liveOwnerMissing: 0,
			liveOwnerOtherTedi: 1,
			liveOwnerOtherOrganization: 1,
			liveShapesInspected: 2,
			guestRemindersWithoutOwner: 0,
			subAgentRowsNotPathV2: 0,
			outboxEntriesWithoutClass: 0,
			pendingDailyEntries: 2,
			legacyPendingPush: 0,
			runtimeAdmissionPredatesChain: 0,
		},
	});
	expect(opened).toStrictEqual(["reused", "older", "broken"]);
});

it("opens nothing without the operator token", async () => {
	const { opened, response } = census({ "X-Service-Binding": "true" });
	expect((await response).status).toBe(403);
	expect(opened).toStrictEqual([]);
});

it("opens only workspace stores that exist and reports an unreadable one", async () => {
	const opened: string[] = [];
	const namespace = (prefix: string) => ({
		idFromName: (name: string) => `${prefix}:${name}`,
		getByName: (name: string) => {
			opened.push(`${prefix}:${name}`);
			return {
				readStoreInventory: async () => {
					throw new Error("unavailable");
				},
			};
		},
	});
	const response = await handleWorkspaceStoreCensus(
		new Request("https://x", {
			method: "POST",
			headers: { "X-Service-Binding": "true", "X-Tedix-Admin-Token": "key" },
			body: JSON.stringify({
				storedIds: ["eu:a", "plain:a", "plain:b", "eu:old"],
				live: ["a", "b"],
				other: ["old", "gone"],
				owners: { a: { tediId: "tedi-a" } },
			}),
		}),
		{
			SECRETS_MASTER_KEY: "key",
			TEDI_AGENT: {
				...namespace("plain"),
				jurisdiction: () => namespace("eu"),
			},
		} as unknown as Cloudflare.Env,
	);
	expect(await response.json()).toMatchObject({
		nextOffset: null,
		summary: {
			liveTedis: 2,
			liveTedisWithWorkspaceStore: 1,
			otherWorkspaceStores: 1,
			unavailable: 1,
		},
		rows: [{ tediId: "tedi-a", store: "workspace", readable: false }],
	});
	expect(opened).toStrictEqual(["eu:a"]);
});
