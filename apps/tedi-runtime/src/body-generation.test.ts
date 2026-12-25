import "../test/mocked-core-store";
import assert from "node:assert/strict";
import { EDGE_TEDI, edgeFetch, tediRequest } from "../test/tedi-edge";

const warnings: unknown[][] = [];
const errors: unknown[][] = [];
const warn = console.warn;
const error = console.error;
console.warn = (...args) => warnings.push(args);
console.error = (...args) => errors.push(args);

const db = {
	prepare: (sql: string) => ({
		bind: () => ({
			all: async () => ({
				results: [
					sql.includes("body_generation_token_hash")
						? { bodyGenerationId: "current", bodyGenerationTokenHash: null }
						: EDGE_TEDI,
				],
			}),
			run: async () =>
				assert.fail("A rejected proof must not mark the body ready"),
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
} finally {
	console.warn = warn;
	console.error = error;
}
