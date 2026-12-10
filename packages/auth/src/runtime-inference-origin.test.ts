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
describe("runtime application origin assertion", () => {
	it("binds provider identity and rejects signature/secret tampering", async () => {
		const token = await signRuntimeInferenceOrigin({
			secret,
			request,
			origin,
			nowMs,
		});
		await expect(
			verifyRuntimeInferenceOrigin({
				secret,
				request: {
					...request,
					execution: { ...request.execution, requestModel: "@cf/other" },
				},
				token,
				nowMs,
			}),
		).rejects.toThrow();
		await expect(
			verifyRuntimeInferenceOrigin({ secret: "other", request, token, nowMs }),
		).rejects.toThrow();
		await expect(
			verifyRuntimeInferenceOrigin({
				secret,
				request,
				token: token.slice(0, -1) + (token.endsWith("0") ? "1" : "0"),
				nowMs,
			}),
		).rejects.toThrow();
	});
	it("rejects purpose-derived key substitution, expiry, future issuance and extended TTL", async () => {
		const token = await signRuntimeInferenceOrigin({
			secret,
			request,
			origin,
			nowMs,
		});
		await expect(
			verifyRuntimeInferenceOrigin({
				secret,
				request,
				token: await resign(token, () => {}, "other-purpose"),
				nowMs,
			}),
		).rejects.toThrow();
		await expect(
			verifyRuntimeInferenceOrigin({
				secret,
				request,
				token,
				nowMs: nowMs + 60_000,
			}),
		).rejects.toThrow();
		await expect(
			verifyRuntimeInferenceOrigin({
				secret,
				request,
				token,
				nowMs: nowMs - 6_000,
			}),
		).rejects.toThrow();
		await expect(
			verifyRuntimeInferenceOrigin({
				secret,
				request,
				token: await resign(token, (p) => {
					p.expiresAt = Number(p.issuedAt) + 61;
				}),
				nowMs,
			}),
		).rejects.toThrow();
	});
});
