/** One agent's caller must not reach every tenant's stores: both proofs count. */
import assert from "node:assert/strict";
import { refuseFleetOperatorRequest } from "./fleet-operator-request";

const env = { SECRETS_MASTER_KEY: "key" } as unknown as Cloudflare.Env;
const binding = { "X-Service-Binding": "true" };
const token = { "X-Tedix-Admin-Token": "key" };

async function status(headers: Record<string, string>, method = "POST") {
	const request = new Request("https://t.test/", { method, headers });
	return (await refuseFleetOperatorRequest(request, env))?.status ?? null;
}

assert.equal(await status({ ...binding, ...token }), null);
assert.equal(await status(binding), 403);
assert.equal(await status(token), 403);
assert.equal(
	await status({ ...binding, "X-Tedix-Admin-Token": "forged" }),
	403,
);
assert.equal(await status({ ...binding, ...token }, "GET"), 405);
