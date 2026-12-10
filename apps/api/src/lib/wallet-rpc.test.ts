import { expect, it } from "vite-plus/test";
import { walletRpc } from "./wallet-rpc";

it("addresses the organization's wallet object and fails on a wallet error status", async () => {
	const seen: { name?: string; url?: string; body?: string } = {};
	const WALLET = {
		idFromName: (name: string) => {
			seen.name = name;
			return name;
		},
		get: () => ({
			fetch: async (url: string, init: RequestInit) => {
				seen.url = url;
				seen.body = init.body as string;
				return seen.url.endsWith("/budget-spend")
					? new Response("no", { status: 503 })
					: Response.json({ allowed: true });
			},
		}),
	} as unknown as DurableObjectNamespace;
	const result = await walletRpc({ WALLET }).wallet("org-1", "release", {
		holdId: "hold-1",
	});
	expect(result).toEqual({ allowed: true });
	expect(seen).toEqual({
		name: "wallet:v1:org-1",
		url: "https://wallet.internal/wallet/release",
		body: JSON.stringify({ holdId: "hold-1" }),
	});
	await expect(
		walletRpc({ WALLET }).wallet("org-1", "budget-spend", { budgetIds: [] }),
	).rejects.toThrow("Wallet status 503");
});
