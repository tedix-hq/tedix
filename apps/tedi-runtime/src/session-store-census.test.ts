import { expect, it, vi } from "vite-plus/test";
import { handleSessionStoreCensus } from "./session-store-census";
import { handleWorkspaceStoreCensus } from "./workspace-store-census";

function census(
	headers: Record<string, string>,
	inspection?: {
		retired: number;
		unmatched: number;
		migration?: { older: number; entries: number };
	},
	unused?: { proven: boolean; storedOwner?: string },
) {
	const opened: string[] = [];
	let old = !!inspection?.migration;
	const env = {
		SECRETS_MASTER_KEY: "key",
		TEDI_AGENT: {
			idFromString: (id: string) => id,
			get: (id: string) => {
				opened.push(id);
				return {
					readSessionStore: async () =>
						old
							? {
									state: "predates_chain",
									entries: 3,
									owner: unused?.storedOwner
										? { tediId: unused.storedOwner, orgId: "org-a" }
										: null,
								}
							: inspection?.migration
								? { state: "current", entries: 3 }
								: { state: "no_table", entries: 0 },
					upgradeSessionStore: async () => {
						opened.push("upgrade:" + id);
						old = false;
						return { state: "upgraded", entriesBefore: 3, entriesAfter: 3 };
					},
				};
			},
			idFromName: (name: string) => `id:${name}`,
			getByName: (name: string) => {
				opened.push(name);
				return {
					readSessionStore: async (includeShapes: boolean) => {
						const shapes = includeShapes
							? {
									guestRemindersWithoutOwner: 0,
									subAgentRowsNotPathV2: 0,
									outboxEntriesWithoutClass: 0,
									pendingDailyEntries: 1,
									legacyPendingPush: 0,
									runtimeAdmissionPredatesChain: 0,
								}
							: undefined;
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
				inspection,
				storedIds: [
					"id:reused",
					"id:older",
					"id:broken",
					"id:gone",
					...(inspection?.migration ? [] : ["id:before-rebind"]),
					"id:nobody",
				],
				live: [
					"reused",
					"older",
					"broken",
					...(inspection && !unused ? [] : ["never-started"]),
				],
				...(unused?.proven ? { neverUsed: ["never-started"] } : {}),
				retired: ["reused", "gone"],
				former: ["reused", "before-rebind", "never-stored"],
				owners: {
					reused: { tediId: "tedi-b", orgId: "org-a" },
					older: { tediId: "tedi-a", orgId: "org-b" },
					"never-started": { tediId: "tedi-new", orgId: "org-a" },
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
			liveTedisNeverUsedWithoutStore: 0,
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

it("checks both inventory counts before opening only retired and unmatched stores", async () => {
	const headers = { "X-Service-Binding": "true", "X-Tedix-Admin-Token": "key" };
	const drift = census(headers, { retired: 1, unmatched: 2 });
	expect((await drift.response).status).toBe(409);
	expect(drift.opened).toEqual([]);
	const result = census(headers, { retired: 1, unmatched: 1 });
	expect(await (await result.response).json()).toEqual({
		ok: true,
		counts: {
			retiredStores: 1,
			unmatchedStores: 1,
			withoutSessionTable: 1,
			current: 1,
			predatingChain: 0,
			unavailable: 0,
			sessionEntries: 2,
		},
	});
	expect(result.opened).toEqual(["gone", "id:nobody"]);
});

it("refuses changed entry counts and upgrades only old non-live tables before recounting", async () => {
	const run = (entries: number) =>
		census(
			{ "X-Service-Binding": "true", "X-Tedix-Admin-Token": "key" },
			{ retired: 1, unmatched: 1, migration: { older: 1, entries } },
		);
	const drift = run(4);
	expect((await drift.response).status).toBe(409);
	expect(drift.opened).toEqual(["gone", "id:nobody"]);
	const good = run(5);
	expect(await (await good.response).json()).toMatchObject({
		counts: {
			current: 2,
			upgraded: 1,
			predatingChain: 0,
			entriesBefore: 5,
			sessionEntries: 5,
			unavailable: 0,
		},
	});
	expect(good.opened.filter((x) => x.startsWith("upgrade:"))).toEqual([
		"upgrade:id:nobody",
	]);
});

it("migrates past a live tedi without a store only when it is proven unused and owns no other store", async () => {
	const run = (unused: { proven: boolean; storedOwner?: string }) =>
		census(
			{ "X-Service-Binding": "true", "X-Tedix-Admin-Token": "key" },
			{ retired: 1, unmatched: 1, migration: { older: 1, entries: 5 } },
			unused,
		);
	const unproven = run({ proven: false });
	expect((await unproven.response).status).toBe(409);
	expect(unproven.opened).toEqual([]);
	const misplaced = run({ proven: true, storedOwner: "tedi-new" });
	expect((await misplaced.response).status).toBe(409);
	expect(misplaced.opened).toEqual(["gone", "id:nobody"]);
	const good = run({ proven: true });
	expect(await (await good.response).json()).toMatchObject({
		counts: { upgraded: 1, predatingChain: 0, sessionEntries: 5 },
	});
});

it("opens only workspace stores that exist and reports an unreadable one", async () => {
	const opened: string[] = [];
	const namespace = (prefix: string) => ({
		idFromName: (name: string) => `${prefix}:${name}`,
		getByName: (name: string) => {
			opened.push(`${prefix}:${name}`);
			return {
				readStoreInventory: async () => {
					if (prefix === "eu") throw new Error("unavailable");
					return { pendingReminders: 0 };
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
		summary: {
			liveTedis: 2,
			liveTedisWithWorkspaceStore: 1,
			otherWorkspaceStores: 1,
			unavailable: 1,
		},
		rows: [
			{ tediId: "tedi-a", store: "workspace", readable: false },
			{ tediId: "tedi-a", store: "other", readable: true },
		],
	});
	expect(opened.sort()).toStrictEqual(["eu:a", "plain:a"]);
});
