import { describe, expect, it } from "vite-plus/test";
import { createLink, createORPCClient } from "./client";

describe("D1 bookmarks", () => {
	it("isolates default links", async () => {
		const seen: (string | null)[] = [];
		const client = () =>
			createORPCClient<{ run: () => Promise<string> }>(
				createLink({
					url: "https://api.example/rpc",
					fetch: async (_input, init) => {
						seen.push(new Headers(init?.headers).get("x-d1-bookmark"));
						return Response.json(
							{ json: "ok" },
							{ headers: { "x-d1-bookmark": "private" } },
						);
					},
				}),
			);
		await client().run();
		await client().run();
		expect(seen).toEqual([null, null]);
	});
});
