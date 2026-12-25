import { describe, expect, it } from "vite-plus/test";
import {
	signRuntimeInferenceOrigin,
	verifyRuntimeInferenceOrigin,
} from "./runtime-inference-origin";
import { deriveHkdfHmacKey, hmacSha256 } from "@tedix/worker-kit/crypto";
const secret = "local assertion test secret";
const nowMs = Date.UTC(2026, 9, 5, 12);
const owner = { orgId: "org", tediId: "tedi", objectId: "a".repeat(64) };
const origin = {
	kind: "unselected_native",
	root: {
		owner,
		objectName: "root",
		className: "AgentTediDO",
		path: [],
		generation: 0,
	},
	selected: {
		owner,
		identityName: "root",
		className: "AgentTediDO",
		facetName: null,
		path: [],
		generation: 0,
	},
	configurationHash: "b".repeat(64),
};
const request = {
	organizationId: "org",
	tediId: "tedi",
	settlementMode: "external",
	source: "observer",
	execution: {
		provider: "workers-ai",
		requestModel: "@cf/test",
		gatewayAccountId: "account",
		gatewayId: "gateway",
		transportKind: "workers-ai-binding",
		apiKind: "workers-ai-chat",
		providerResource: null,
		providerOrigin: null,
		deployment: null,
	},
	workItemId: null,
	estimatedInputTokens: 10,
	estimatedOutputTokens: 20,
	runId: null,
	traceId: null,
	idempotencyKey: "original-request",
	metadata: { source: "observer:test" },
};
async function resign(
	token: string,
	change: (payload: Record<string, unknown>) => void,
	purpose = "tedix.runtime-inference-origin.v1",
) {
	const payload = JSON.parse(
		Buffer.from(token.split(".")[0]!, "base64url").toString("utf8"),
	);
	change(payload);
	const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url");
	const bytes = await hmacSha256(
		await deriveHkdfHmacKey(secret, purpose),
		encoded,
	);
	return `${encoded}.${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}
async function signed() {
	const token = await signRuntimeInferenceOrigin({
		secret,
		request,
		origin,
		nowMs,
	});
	const verify = (
		change: Partial<Parameters<typeof verifyRuntimeInferenceOrigin>[0]>,
	) =>
		verifyRuntimeInferenceOrigin({ secret, request, token, nowMs, ...change });
	return { token, verify };
}
describe("runtime application origin assertion", () => {
	it("rejects another provider identity, signing secret or key purpose", async () => {
		const { token, verify } = await signed();
		await expect(
			verify({
				request: {
					...request,
					execution: { ...request.execution, requestModel: "@cf/other" },
				},
			}),
		).rejects.toThrow();
		await expect(verify({ secret: "other" })).rejects.toThrow();
		await expect(
			verify({ token: await resign(token, () => {}, "other-purpose") }),
		).rejects.toThrow();
	});
	it("rejects expiry, future issuance and extended TTL", async () => {
		const { token, verify } = await signed();
		// An unchanged re-signed token passes, so the refusals below are about time.
		await expect(
			verify({ token: await resign(token, () => {}) }),
		).resolves.toEqual(origin);
		await expect(verify({ nowMs: nowMs + 60_000 })).rejects.toThrow();
		await expect(verify({ nowMs: nowMs - 6_000 })).rejects.toThrow();
		await expect(
			verify({
				token: await resign(token, (p) => {
					p.expiresAt = Number(p.issuedAt) + 61;
				}),
			}),
		).rejects.toThrow();
	});
});
