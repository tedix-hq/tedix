import { expect, it, vi } from "vite-plus/test";
import { handleSessionStoreCensus } from "./session-store-census";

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
						if (name === "broken") throw new Error("unavailable");
						return name === "older"
							? { state: "predates_chain", entries: 3 }
							: { state: "current", entries: 2 };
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
				retired: ["reused", "gone"],
				former: ["reused", "before-rebind", "never-stored"],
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
		},
	});
	expect(opened).toStrictEqual(["reused", "older", "broken"]);
});

it("opens nothing without the operator token", async () => {
	const { opened, response } = census({ "X-Service-Binding": "true" });
	expect((await response).status).toBe(403);
	expect(opened).toStrictEqual([]);
});
