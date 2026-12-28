import "../test/mocked-core-store";
import assert from "node:assert/strict";
import { hashTediBodyGenerationToken } from "@tedix/auth/tedi-body-generation";
import { EDGE_TEDI, edgeFetch, tediRequest } from "../test/tedi-edge";

const warnings: unknown[][] = [];
const errors: unknown[][] = [];
const warn = console.warn;
const error = console.error;
console.warn = (...args) => warnings.push(args);
console.error = (...args) => errors.push(args);

const proofToken = "private-test-proof";
let storeFailure: "read" | "write" | undefined;
const db = {
	prepare: (sql: string) => ({
		bind: () => ({
			all: async () => {
				if (!sql.includes("body_generation_token_hash"))
					return { results: [EDGE_TEDI] };
				if (storeFailure === "read") throw new Error(proofToken);
				return {
					results: [
						{
							bodyGenerationId: "current",
							bodyGenerationTokenHash:
								storeFailure === "write"
									? await hashTediBodyGenerationToken(proofToken)
									: null,
							bodyGenerationTokenExpiresAt: new Date(
								Date.now() + 60_000,
							).toISOString(),
						},
					],
				};
			},
			run: async () => {
				if (storeFailure === "write") throw new Error(proofToken);
				assert.fail("A rejected proof must not mark the body ready");
			},
		}),
	}),
};

try {
	for (const [generationId, token, reason] of [
		["previous", "proof", "generation_mismatch"],
		["current", "proof", "invalid_token"],
		["current", null, "incomplete_proof"],
		[null, null, null],
	] as const) {
		const headers = new Headers();
		if (generationId) headers.set("X-Tedix-Body-Generation-Id", generationId);
		if (token) headers.set("X-Tedix-Body-Generation-Token", token);
		const { response } = await edgeFetch(
			tediRequest("/.well-known/oauth-protected-resource", { headers }),
			{ env: { DB: db } },
		);
		assert.equal(response.status, 200);
		const expectedWarning = [
			"[tedi.body-generation] rejected stale or invalid proof",
			{ tediId: EDGE_TEDI.id, reason },
		];
		assert.deepEqual(warnings.splice(0), reason ? [expectedWarning] : []);
		assert.deepEqual(errors, []);
	}
	for (const operation of ["read", "write"] as const) {
		storeFailure = operation;
		const { response } = await edgeFetch(
			tediRequest("/.well-known/oauth-protected-resource", {
				headers: {
					"X-Tedix-Body-Generation-Id": "current",
					"X-Tedix-Body-Generation-Token": proofToken,
				},
			}),
			{ env: { DB: db } },
		);
		assert.equal(response.status, 200);
		assert.deepEqual(warnings.splice(0), [
			[
				"[tedi.body-generation] generation store operation failed",
				{
					reason: `store_${operation}_failed`,
				},
			],
		]);
		const diagnostics = errors.splice(0);
		assert.deepEqual(
			diagnostics.map(([entry]) => (entry as { event?: string }).event),
			["db.query.failed"],
		);
		assert.ok(!JSON.stringify(diagnostics).includes(proofToken));
	}
	// A trusted message reaches the tedi while its readiness is still being
	// recorded, and is answered once that is done. An untrusted one is refused.
	storeFailure = undefined;
	const recorded = Promise.withResolvers<void>();
	const slowDb = {
		prepare: (sql: string) => ({
			bind: () => ({
				all: async () => {
					if (!sql.includes("body_generation_token_hash"))
						return { results: [EDGE_TEDI] };
					await recorded.promise;
					return { results: [] };
				},
			}),
		}),
	};
	const send = (
		serviceBinding: boolean,
		doResponse?: () => Response,
	): ReturnType<typeof edgeFetch> =>
		edgeFetch(
			tediRequest("/hooks/inject", {
				method: "POST",
				body: "{}",
				serviceBinding,
				headers: {
					"X-Tedix-Body-Generation-Id": "current",
					"X-Tedix-Body-Generation-Token": proofToken,
				},
			}),
			{ env: { DB: slowDb }, doResponse },
		);
	const reached = Promise.withResolvers<void>();
	let answered = false;
	const message = send(true, () => {
		reached.resolve();
		return Response.json({ ok: true });
	}).then((run) => {
		answered = true;
		return run;
	});
	await reached.promise;
	await new Promise((resolve) => setTimeout(resolve, 5));
	assert.equal(answered, false);
	recorded.resolve();
	assert.equal((await message).response.status, 200);
	assert.equal(warnings.splice(0).length, 1);
	const refused = await send(false);
	assert.equal(refused.response.status, 403);
	assert.equal(refused.forwarded.length, 0);
} finally {
	console.warn = warn;
	console.error = error;
}
