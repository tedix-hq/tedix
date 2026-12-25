import { expect, it, vi } from "vite-plus/test";
import { handleSessionStoreCensus } from "./session-store-census";

function census(
	headers: Record<string, string>,
	inspection?: { retired: number; unmatched: number },
) {
	const opened: string[] = [];
	const env = {
		SECRETS_MASTER_KEY: "key",
		TEDI_AGENT: {
			idFromString: (id: string) => id,
			get: (id: string) => {
				opened.push(id);
				return {
					readSessionStore: async () => ({ state: "no_table", entries: 0 }),
				};
			},
			idFromName: (name: string) => `id:${name}`,
			getByName: (name: string) => {
				opened.push(name);
				return {
					readSessionStore: async () => {
						if (name === "broken") throw new Error("unavailable");
						const owner = { tediId: "tedi-a", orgId: "org-a" };
						return name === "older"
							? { state: "predates_chain", entries: 3, owner }
							: { state: "current", entries: 2, owner };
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
					"id:before-rebind",
					"id:nobody",
				],
				live: [
					"reused",
					"older",
					"broken",
					...(inspection ? [] : ["never-started"]),
				],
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
