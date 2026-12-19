import { describe, expect, test } from "bun:test";
import {
	assertApprovedKeyframe,
	assertApprovedKeyframePair,
	extractGeminiKeyframe,
	geminiProductKeyframeRequest,
	parseAndEnforceKeyframeJudgment,
	validateProductKeyframeRequest,
	validateVeoAssetReferenceRequest,
	validateVeoBackgroundRequest,
	veoAssetReferenceRequest,
	veoBackgroundRequest,
} from "../src/vertex-product-keyframes";

const reference = { mimeType: "image/jpeg", data: "YQ==" };
const keyframeRequest = {
	productContext: "approved bicycle",
	prompt: "riding on a forest path",
	referenceImages: [reference],
};

function geminiResponse(
	...parts: Array<{ text: string } | { inlineData: Partial<typeof reference> }>
) {
	return { candidates: [{ content: { parts } }] };
}

describe("Gemini product keyframes", () => {
	test("uses approved references and defaults to landscape", () => {
		const secondReference = { mimeType: "image/png", data: "Yg==" };
		const input = validateProductKeyframeRequest({
			...keyframeRequest,
			referenceImages: [reference, secondReference],
		});
		expect(geminiProductKeyframeRequest(input)).toMatchObject({
			contents: [
				{
					parts: [
						{ text: expect.any(String) },
						{ inlineData: reference },
						{ inlineData: secondReference },
					],
				},
			],
			generationConfig: { imageConfig: { aspectRatio: "16:9" } },
		});
	});

	test("requests a vertical keyframe for vertical video", () => {
		const input = validateProductKeyframeRequest({
			...keyframeRequest,
			aspectRatio: "9:16",
		});
		expect(geminiProductKeyframeRequest(input)).toMatchObject({
			generationConfig: { imageConfig: { aspectRatio: "9:16" } },
		});
	});

	test.each([
		["unsupported aspect ratio", { aspectRatio: "1:1" }, "aspectRatio"],
		["too many candidates", { sampleCount: 5 }, "sampleCount"],
	])("rejects %s", (_name, overrides, message) => {
		expect(() =>
			validateProductKeyframeRequest({ ...keyframeRequest, ...overrides }),
		).toThrow(message);
	});

	test("extracts the image from a response that also contains text", () => {
		const image = { mimeType: "image/png", data: "Yg==" };
		const response = geminiResponse(
			{ text: "Generated image" },
			{ inlineData: image },
		);
		expect(extractGeminiKeyframe(response, 1)).toMatchObject(image);
	});

	test("rejects a Gemini keyframe with no image MIME type", () => {
		const response = geminiResponse({ inlineData: { data: "Yg==" } });
		expect(() => extractGeminiKeyframe(response, 1)).toThrow("malformed");
	});

	test("overrides judge approvals below the fidelity floor or with findings", () => {
		const response = geminiResponse({
			text: JSON.stringify({
				approvedCandidateIndexes: [0, 1, 2],
				summary: "mixed",
				candidates: [
					{ productFidelityScore: 85, findings: [] },
					{ productFidelityScore: 84, findings: [] },
					{ productFidelityScore: 95, findings: ["Wrong frame colour"] },
				].map((candidate, index) => ({ ...candidate, index, verdict: "pass" })),
			}),
		});
		expect(
			parseAndEnforceKeyframeJudgment(response, 3).approvedCandidateIndexes,
		).toEqual([0]);
	});

	test("rejects incomplete judge output", () => {
		expect(() =>
			parseAndEnforceKeyframeJudgment(geminiResponse({ text: "{}" }), 2),
		).toThrow("structural validation");
	});
});

describe("Sealed keyframe receipts", () => {
	const receiptSha256 = "receipt-hash";
	const candidates = [0, 1].map((index) => ({
		index,
		r2Key: `video-keyframes/org/gate/${index}.png`,
		sha256: `candidate-${index}-hash`,
		mimeType: "image/png",
		fidelityStatus: "approved" as const,
		productFidelityScore: 95,
	}));
	const receipt = {
		schemaVersion: "tedix.product-keyframe-gate.v1" as const,
		gateId: "gate",
		organizationId: "org",
		productContextSha256: "product-hash",
		referenceSha256s: ["reference-hash"],
		judgeModel: "gemini-2.5-pro" as const,
		approvalThreshold: 90,
		approvedCandidateIndexes: [0, 1],
		candidates,
		createdAt: "2026-08-22T00:00:00.000Z",
	};

	const [first, last] = candidates.map((candidate) => ({
		r2Key: candidate.r2Key,
		sha256: candidate.sha256,
		metadata: {
			gateId: receipt.gateId,
			candidateIndex: String(candidate.index),
			fidelityStatus: candidate.fidelityStatus as string,
			productFidelityScore: String(candidate.productFidelityScore),
			judgeModel: receipt.judgeModel,
			receiptSha256,
		},
	}));

	function verifyPair({ start = first, end = last } = {}) {
		assertApprovedKeyframePair(
			receipt.organizationId,
			start.r2Key,
			end.r2Key,
			start.metadata,
			end.metadata,
			receipt,
			receiptSha256,
			receipt.productContextSha256,
			start.sha256,
			end.sha256,
		);
	}

	test("admits a sealed pair from a legacy receipt", () => {
		expect(() => verifyPair()).not.toThrow();
	});

	test.each([
		[
			"a duplicate endpoint",
			{ end: first },
			"distinct approved keyframe endpoints",
		],
		[
			"a cross-gate endpoint",
			{
				end: { ...last, metadata: { ...last.metadata, gateId: "other-gate" } },
			},
			"same fidelity gate",
		],
		[
			"a rejected endpoint",
			{
				start: {
					...first,
					metadata: { ...first.metadata, fidelityStatus: "rejected" },
				},
			},
			"fidelity approval",
		],
		[
			"altered endpoint bytes",
			{ end: { ...last, sha256: "mutated-hash" } },
			"not admitted by its fidelity receipt",
		],
	])("rejects %s", (_name, endpoints, message) => {
		expect(() => verifyPair(endpoints)).toThrow(message);
	});

	test("rejects replaying an approved gate for another product", () => {
		expect(() =>
			assertApprovedKeyframe(
				receipt.organizationId,
				first.r2Key,
				first.metadata,
				receipt,
				receiptSha256,
				"different-product-hash",
				first.sha256,
			),
		).toThrow("receipt does not match");
	});
});

describe("Veo provider requests", () => {
	const assetRequest = {
		model: "veo-3.1-generate-001",
		prompt: "The approved bicycle rides through a forest.",
		referenceImages: [reference, reference, reference],
	};

	test("forwards three asset references in an eight-second request", () => {
		const asset = {
			image: { bytesBase64Encoded: "YQ==", mimeType: "image/jpeg" },
			referenceType: "asset",
		};
		expect(
			veoAssetReferenceRequest(validateVeoAssetReferenceRequest(assetRequest)),
		).toMatchObject({
			instances: [{ referenceImages: [asset, asset, asset] }],
			parameters: { durationSeconds: 8 },
		});
	});

	test.each([
		[
			"four asset references",
			{ referenceImages: [...assetRequest.referenceImages, reference] },
			"1-3",
		],
		["a four-second duration", { durationSeconds: 4 }, "requires 8 seconds"],
	])("rejects %s", (_name, overrides, message) => {
		expect(() =>
			validateVeoAssetReferenceRequest({ ...assetRequest, ...overrides }),
		).toThrow(message);
	});

	test("builds a product-free Veo background request", () => {
		const prompt = "Empty forest trail, no bicycle or rider.";
		const input = validateVeoBackgroundRequest({
			model: assetRequest.model,
			prompt,
		});
		expect(veoBackgroundRequest(input)).toEqual({
			instances: [{ prompt }],
			parameters: {
				aspectRatio: "16:9",
				sampleCount: 1,
				durationSeconds: 8,
			},
		});
	});
});
