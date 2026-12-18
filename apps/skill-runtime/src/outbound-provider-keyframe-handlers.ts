import { PRODUCT_KEYFRAME_JUDGE_MODEL } from "@tedix/api-contract/constants/model-ids";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import {
	extractGeminiKeyframe,
	geminiProductKeyframeRequest,
	keyframeJudgePrompt,
	keyframeJudgeResponseSchema,
	parseAndEnforceKeyframeJudgment,
	PRODUCT_KEYFRAME_FIDELITY_THRESHOLD,
	type KeyframeGateReceipt,
	validateProductKeyframeRequest,
	assertApprovedKeyframePair,
} from "./vertex-product-keyframes";
import { base64ToBytes } from "./outbound-helpers";
import {
	sendGoogleModel,
	vertexModels,
	vertexReady,
	vertexUnavailable,
	type OutboundProviderHost,
} from "./outbound-provider-google-host";

export async function verifyProductKeyframeGate(
	host: OutboundProviderHost,
	request: Request,
): Promise<Response> {
	const { props } = host;
	const input = (await request.json().catch(() => null)) as {
		gateId?: unknown;
		receiptSha256?: unknown;
		productContext?: unknown;
	} | null;
	const organizationId = props.organizationId ?? "";
	if (
		!organizationId ||
		!input ||
		typeof input.gateId !== "string" ||
		!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
			input.gateId,
		) ||
		typeof input.receiptSha256 !== "string" ||
		!/^[0-9a-f]{64}$/i.test(input.receiptSha256) ||
		typeof input.productContext !== "string" ||
		input.productContext.length < 1 ||
		input.productContext.length > 4_000
	) {
		return Response.json(
			{ error: "valid keyframe gate verification request required" },
			{ status: 400 },
		);
	}
	try {
		const receiptObject = await host.env.VIDEO_BUCKET.get(
			`video-keyframes/${organizationId}/${input.gateId}/receipt.json`,
		);
		if (!receiptObject)
			return Response.json(
				{ error: "keyframe fidelity receipt not found" },
				{ status: 404 },
			);
		const receiptJson = await receiptObject.text();
		const receiptSha256 = await sha256Hex(receiptJson);
		if (
			receiptSha256 !== input.receiptSha256 ||
			receiptObject.customMetadata?.receiptSha256 !== receiptSha256
		) {
			throw new Error("keyframe fidelity receipt hash mismatch");
		}
		const receipt = JSON.parse(receiptJson) as KeyframeGateReceipt;
		const approved = receipt.approvedCandidateIndexes
			.map((index) => receipt.candidates.find((item) => item.index === index))
			.filter((item): item is KeyframeGateReceipt["candidates"][number] =>
				Boolean(item),
			);
		if (approved.length < 2)
			throw new Error(
				"keyframe fidelity receipt admits fewer than two candidates",
			);
		const firstCandidate = approved[0]!;
		const lastCandidate = approved[1]!;
		const [first, last] = await Promise.all([
			host.env.VIDEO_BUCKET.get(firstCandidate.r2Key),
			host.env.VIDEO_BUCKET.get(lastCandidate.r2Key),
		]);
		if (!first || !last)
			throw new Error("approved keyframe endpoint not found");
		const [firstBytes, lastBytes] = await Promise.all([
			first.arrayBuffer(),
			last.arrayBuffer(),
		]);
		assertApprovedKeyframePair(
			organizationId,
			firstCandidate.r2Key,
			lastCandidate.r2Key,
			first.customMetadata,
			last.customMetadata,
			receipt,
			receiptSha256,
			await sha256Hex(input.productContext),
			await sha256Hex(new Uint8Array(firstBytes)),
			await sha256Hex(new Uint8Array(lastBytes)),
		);
		return Response.json({
			verified: true,
			gateId: receipt.gateId,
			receiptR2Key: `video-keyframes/${organizationId}/${receipt.gateId}/receipt.json`,
			receiptSha256,
			judgment: {
				approvedCandidateIndexes: receipt.approvedCandidateIndexes,
			},
			keyframes: receipt.candidates.map((candidate) => ({
				...candidate,
				approved: candidate.fidelityStatus === "approved",
			})),
			motionAllowed: true,
		});
	} catch (error) {
		return Response.json(
			{ error: error instanceof Error ? error.message : String(error) },
			{ status: 403 },
		);
	}
}

export async function generateAndJudgeProductKeyframes(
	host: OutboundProviderHost,
	request: Request,
): Promise<Response> {
	const { props } = host;
	let input;
	try {
		input = validateProductKeyframeRequest(await request.json());
	} catch (error) {
		return Response.json(
			{ error: error instanceof Error ? error.message : String(error) },
			{ status: 400 },
		);
	}
	// One payer for the whole gate: its candidates and their judgment.
	const route = await host.admitGoogle("gemini-2.5-flash-image");
	if (route instanceof Response) return route;
	if (route.payer === "tedix" && !vertexReady(props))
		return vertexUnavailable();
	const endpoint = vertexModels(props);
	const globalEndpoint = endpoint
		.replace(
			"https://us-central1-aiplatform.googleapis.com",
			"https://aiplatform.googleapis.com",
		)
		.replace("/locations/us-central1/", "/locations/global/");
	const keyframes = [];
	for (let index = 0; index < input.sampleCount; index++) {
		const generation = await sendGoogleModel(
			host,
			route,
			{
				model: "gemini-2.5-flash-image",
				method: "generateContent",
				body: geminiProductKeyframeRequest(input),
				vertexUrl: `${globalEndpoint}/gemini-2.5-flash-image:generateContent`,
			},
			{
				source: "skill-media-bridge",
				model: "gemini-2.5-flash-image",
				usageKind: "image_generation",
				usageUnit: "images",
				usageQuantity: 1,
				extractUsageTokens: true,
			},
		);
		const generationBody = await generation.json().catch(() => null);
		if (!generation.ok || !generationBody)
			return Response.json(
				{
					error: `Vertex Gemini keyframe generation failed: ${generation.status}`,
				},
				{ status: 502 },
			);
		try {
			keyframes.push(extractGeminiKeyframe(generationBody, index));
		} catch (error) {
			return Response.json(
				{ error: error instanceof Error ? error.message : String(error) },
				{ status: 502 },
			);
		}
	}
	const primaryReference = input.referenceImages[0]!;
	keyframes.push({
		data: primaryReference.data ?? "",
		mimeType: primaryReference.mimeType ?? "image/jpeg",
		label: "Primary approved listing identity anchor",
	});
	const parts: Array<Record<string, unknown>> = [
		{ text: keyframeJudgePrompt(input.productContext, keyframes.length) },
	];
	for (const [index, image] of input.referenceImages.entries())
		parts.push(
			{ text: `Approved reference ${index + 1}:` },
			{ inlineData: { mimeType: image.mimeType, data: image.data } },
		);
	for (const [index, image] of keyframes.entries())
		parts.push(
			{ text: `Generated candidate ${index}:` },
			{ inlineData: { mimeType: image.mimeType, data: image.data } },
		);
	const judge = await sendGoogleModel(
		host,
		route,
		{
			model: PRODUCT_KEYFRAME_JUDGE_MODEL,
			method: "generateContent",
			body: {
				contents: [{ role: "user", parts }],
				generationConfig: {
					temperature: 0.1,
					responseMimeType: "application/json",
					responseSchema: keyframeJudgeResponseSchema,
				},
			},
			vertexUrl: `${endpoint}/${PRODUCT_KEYFRAME_JUDGE_MODEL}:generateContent`,
		},
		{
			source: "skill-media-bridge",
			model: PRODUCT_KEYFRAME_JUDGE_MODEL,
			extractUsageTokens: true,
		},
	);
	const judgeBody = await judge.json().catch(() => null);
	if (!judge.ok || !judgeBody)
		return Response.json(
			{ error: `Vertex keyframe judge failed: ${judge.status}` },
			{ status: 502 },
		);
	try {
		const judgment = parseAndEnforceKeyframeJudgment(
			judgeBody,
			keyframes.length,
		);
		const gateId = crypto.randomUUID();
		const preparedKeyframes = await Promise.all(
			keyframes.map(async (keyframe, index) => {
				const bytes = base64ToBytes(keyframe.data);
				return {
					bytes,
					index,
					keyframe,
					r2Key: `video-keyframes/${props.organizationId}/${gateId}/${index}.png`,
					sha256: await sha256Hex(bytes),
				};
			}),
		);
		const receipt: KeyframeGateReceipt = {
			schemaVersion: "tedix.product-keyframe-gate.v2",
			gateId,
			organizationId: props.organizationId ?? "",
			productContextSha256: await sha256Hex(input.productContext),
			referenceSha256s: await Promise.all(
				input.referenceImages.map((image) =>
					sha256Hex(base64ToBytes(image.data)),
				),
			),
			judgeModel: PRODUCT_KEYFRAME_JUDGE_MODEL,
			approvalThreshold: PRODUCT_KEYFRAME_FIDELITY_THRESHOLD,
			approvedCandidateIndexes: judgment.approvedCandidateIndexes,
			candidates: preparedKeyframes.map(
				({ index, keyframe, r2Key, sha256 }) => ({
					index,
					r2Key,
					sha256,
					mimeType: keyframe.mimeType,
					fidelityStatus: judgment.approvedCandidateIndexes.includes(index)
						? "approved"
						: "rejected",
					productFidelityScore:
						judgment.candidates[index]?.productFidelityScore ?? 0,
				}),
			),
			createdAt: new Date().toISOString(),
		};
		const receiptJson = JSON.stringify(receipt);
		const receiptSha256 = await sha256Hex(receiptJson);
		const receiptR2Key = `video-keyframes/${props.organizationId}/${gateId}/receipt.json`;
		await host.env.VIDEO_BUCKET.put(receiptR2Key, receiptJson, {
			httpMetadata: { contentType: "application/json" },
			customMetadata: { kind: "product-keyframe-gate", receiptSha256 },
		});
		const keyframeReceipts = [];
		for (const { bytes, index, keyframe, r2Key, sha256 } of preparedKeyframes) {
			const candidate = judgment.candidates[index];
			const approved = judgment.approvedCandidateIndexes.includes(index);
			await host.env.VIDEO_BUCKET.put(r2Key, bytes, {
				httpMetadata: { contentType: keyframe.mimeType },
				customMetadata: {
					kind: "product-keyframe",
					gateId,
					candidateIndex: String(index),
					fidelityStatus: approved ? "approved" : "rejected",
					productFidelityScore: String(candidate?.productFidelityScore ?? 0),
					judgeModel: PRODUCT_KEYFRAME_JUDGE_MODEL,
					receiptSha256,
				},
			});
			keyframeReceipts.push({
				r2Key,
				mimeType: keyframe.mimeType,
				sizeBytes: bytes.byteLength,
				sha256,
				approved,
				productFidelityScore: candidate?.productFidelityScore ?? 0,
				source:
					index === preparedKeyframes.length - 1
						? "approved-reference"
						: "generated",
			});
		}
		return Response.json({
			model: "gemini-2.5-flash-image",
			judgeModel: PRODUCT_KEYFRAME_JUDGE_MODEL,
			payer: route.payer,
			keyframes: keyframeReceipts,
			gateId,
			receiptR2Key,
			receiptSha256,
			judgment,
			motionAllowed: judgment.approvedCandidateIndexes.length >= 2,
			usageMetadata:
				(judgeBody as { usageMetadata?: unknown }).usageMetadata ?? null,
		});
	} catch (error) {
		return Response.json(
			{ error: error instanceof Error ? error.message : String(error) },
			{ status: 502 },
		);
	}
}
