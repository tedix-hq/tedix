import { sha256 as createSha256 } from "@noble/hashes/sha2.js";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import {
	vertexInlineVideoByteLength,
	vertexInlineVideoStream,
	vertexOperationDone,
} from "./vertex-inline-video";
import {
	extractJudgeJson,
	isOrganizationOwnedJudgeVideoKey,
	MAX_JUDGE_VIDEO_BYTES,
	validateReferenceImages,
	videoJudgePrompt,
	videoJudgeResponseSchema,
} from "./vertex-video-judge";
import {
	extractGeminiKeyframe,
	geminiProductKeyframeRequest,
	assertApprovedKeyframe,
	keyframeJudgePrompt,
	keyframeJudgeResponseSchema,
	parseAndEnforceKeyframeJudgment,
	PRODUCT_KEYFRAME_FIDELITY_THRESHOLD,
	type KeyframeGateReceipt,
	validateProductKeyframeRequest,
	validateVeoAssetReferenceRequest,
	validateVeoBackgroundRequest,
	assertApprovedKeyframePair,
	veoAssetReferenceRequest,
	veoBackgroundRequest,
} from "./vertex-product-keyframes";
import type { SkillRuntimeEnv } from "./env";
import type { OutboundProxyProps } from "./outbound-proxy";
import {
	getGoogleAccessToken,
	serviceAccountProjectId,
} from "./outbound-google-auth";
import {
	bytesToBase64,
	base64ToBytes,
	videoAssetKey,
	fetchHttpOnly,
} from "./outbound-helpers";
import { googleModelCall, isVertexRegionalHost } from "./vertex-host";
import {
	GEMINI_API_ORIGIN,
	geminiModelUrl,
	geminiOperationVideoUri,
	pinOperation,
	readOperation,
	type GoogleRoute,
	type TenantGoogleRoute,
} from "./google-provider-route";
import {
	assertVertexRequestSize,
	vertexModelFromPath,
} from "@tedix/worker-kit/vertex-governance";

const MAX_VIDEO_ASSET_BYTES = 100_000_000;

export interface VertexCallMeta {
	source: string;
	model: string;
	usageKind?: string;
	usageUnit?: string;
	usageQuantity?: number;
	extractUsageTokens?: boolean;
	/** Reads an operation's state: an own key's ledger leaves it out. */
	operationRead?: boolean;
}

export interface OutboundProviderHost {
	props: OutboundProxyProps;
	env: Pick<SkillRuntimeEnv, "VIDEO_BUCKET">;
	callVertex(request: Request, meta: VertexCallMeta): Promise<Response>;
	assertVertexDailyBudget(surface: string): Promise<void>;
	/**
	 * Who pays this Google model call, from the organization's Providers. A
	 * pin keeps a poll or import on the key its operation started on. A
	 * refusal comes back as the Response to return.
	 */
	admitGoogle(
		model: string,
		pin?: string | null,
	): Promise<GoogleRoute | Response>;
	/** Send a call the organization's own Google key pays and record it. */
	callOwnKey(
		route: TenantGoogleRoute,
		request: Request,
		meta: VertexCallMeta,
	): Promise<Response>;
}

const vertexUnavailable = () =>
	Response.json(
		{ error: "configured Vertex credentials required" },
		{ status: 503 },
	);

/** Whether Tedix's Vertex project can run a Tedix-paid media call. */
function vertexReady(props: OutboundProxyProps): boolean {
	return Boolean(props.googleServiceAccountKey && props.vertexVideoEndpoint);
}

/** The same, for a call that must reach a regional Vertex host. */
function regionalVertexReady(props: OutboundProxyProps, url: string): boolean {
	try {
		return vertexReady(props) && isVertexRegionalHost(new URL(url).hostname);
	} catch {
		return false;
	}
}

/**
 * Send one media model call the way admission chose: on Tedix's Vertex
 * project at `vertexUrl`, or on the Gemini API with the organization's key.
 */
async function sendGoogleModel(
	host: OutboundProviderHost,
	route: GoogleRoute,
	call: { model: string; method: string; body: unknown; vertexUrl: string },
	meta: VertexCallMeta,
): Promise<Response> {
	if (route.payer === "tenant")
		return host.callOwnKey(
			route,
			new Request(geminiModelUrl(call.model, call.method), {
				method: "POST",
				headers: {
					"x-goog-api-key": route.apiKey,
					"content-type": "application/json",
				},
				body: JSON.stringify(call.body),
				redirect: "manual",
			}),
			meta,
		);
	return host.callVertex(
		new Request(call.vertexUrl, {
			method: "POST",
			headers: {
				authorization: `Bearer ${await getGoogleAccessToken(host.props.googleServiceAccountKey!)}`,
				"content-type": "application/json",
			},
			body: JSON.stringify(call.body),
			redirect: "manual",
		}),
		meta,
	);
}

/** The Vertex model collection of the configured media endpoint. */
const vertexModels = (props: OutboundProxyProps) =>
	(props.vertexVideoEndpoint ?? "").replace(/\/models\/?$/, "/models");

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

export async function submitVertexVeoBackground(
	host: OutboundProviderHost,
	request: Request,
): Promise<Response> {
	const { props } = host;
	let input;
	try {
		input = validateVeoBackgroundRequest(await request.json());
	} catch (error) {
		return Response.json(
			{ error: error instanceof Error ? error.message : String(error) },
			{ status: 400 },
		);
	}
	const route = await host.admitGoogle(input.model);
	if (route instanceof Response) return route;
	if (route.payer === "tedix" && !vertexReady(props))
		return vertexUnavailable();
	const upstream = await sendGoogleModel(
		host,
		route,
		{
			model: input.model,
			method: "predictLongRunning",
			body: veoBackgroundRequest(input),
			vertexUrl: `${vertexModels(props)}/${encodeURIComponent(input.model)}:predictLongRunning`,
		},
		{
			source: "skill-media-bridge",
			model: input.model,
			usageKind: "other",
			usageUnit: "seconds",
			usageQuantity: input.durationSeconds,
		},
	);
	const body = (await upstream.json().catch(() => null)) as {
		name?: string;
		error?: { message?: string };
	} | null;
	if (!upstream.ok || !body?.name)
		return Response.json(
			{
				error: `Vertex background submit failed (${upstream.status}): ${body?.error?.message ?? "no operation name"}`,
			},
			{ status: 502 },
		);
	return Response.json({
		operationName: pinOperation(route, body.name),
		payer: route.payer,
		model: input.model,
		productPixelsGenerated: false,
		durationSeconds: input.durationSeconds,
	});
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
			model: "gemini-2.5-pro",
			method: "generateContent",
			body: {
				contents: [{ role: "user", parts }],
				generationConfig: {
					temperature: 0.1,
					responseMimeType: "application/json",
					responseSchema: keyframeJudgeResponseSchema,
				},
			},
			vertexUrl: `${endpoint}/gemini-2.5-pro:generateContent`,
		},
		{
			source: "skill-media-bridge",
			model: "gemini-2.5-pro",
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
			judgeModel: "gemini-2.5-pro",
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
					judgeModel: "gemini-2.5-pro",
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
			judgeModel: "gemini-2.5-pro",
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

export async function submitVertexVeoReferenceAssets(
	host: OutboundProviderHost,
	request: Request,
): Promise<Response> {
	const { props } = host;
	let input;
	try {
		input = validateVeoAssetReferenceRequest(await request.json());
	} catch (error) {
		return Response.json(
			{ error: error instanceof Error ? error.message : String(error) },
			{ status: 400 },
		);
	}
	const route = await host.admitGoogle(input.model);
	if (route instanceof Response) return route;
	if (route.payer === "tedix" && !vertexReady(props))
		return vertexUnavailable();
	const upstream = await sendGoogleModel(
		host,
		route,
		{
			model: input.model,
			method: "predictLongRunning",
			body: veoAssetReferenceRequest(input),
			vertexUrl: `${vertexModels(props)}/${encodeURIComponent(input.model)}:predictLongRunning`,
		},
		{
			source: "skill-media-bridge",
			model: input.model,
			usageKind: "other",
			usageUnit: "seconds",
			usageQuantity: input.durationSeconds,
		},
	);
	const body = (await upstream.json().catch(() => null)) as {
		name?: string;
		error?: { message?: string };
	} | null;
	if (!upstream.ok || !body?.name)
		return Response.json(
			{
				error: `Vertex asset-reference submit failed (${upstream.status}): ${body?.error?.message ?? "no operation name"}`,
			},
			{ status: 502 },
		);
	return Response.json({
		operationName: pinOperation(route, body.name),
		payer: route.payer,
		model: input.model,
		referenceImageCount: input.referenceImages.length,
		referenceType: "asset",
		durationSeconds: input.durationSeconds,
	});
}

export async function submitVertexVeoKeyframes(
	host: OutboundProviderHost,
	request: Request,
	url: URL,
): Promise<Response> {
	const { props } = host;
	const singleFrame = url.pathname === "/submit-vertex-veo-keyframe";
	const input = (await request.json().catch(() => null)) as {
		model?: unknown;
		prompt?: unknown;
		frameR2Key?: unknown;
		firstFrameR2Key?: unknown;
		lastFrameR2Key?: unknown;
		productContext?: unknown;
		aspectRatio?: unknown;
		durationSeconds?: unknown;
	} | null;
	const organizationId = props.organizationId ?? "";
	const prefix = `video-keyframes/${organizationId}/`;
	const firstFrameR2Key = singleFrame
		? input?.frameR2Key
		: input?.firstFrameR2Key;
	if (
		!organizationId ||
		!input ||
		typeof input.model !== "string" ||
		!/^[a-zA-Z0-9._-]{1,128}$/.test(input.model) ||
		typeof input.prompt !== "string" ||
		input.prompt.length < 1 ||
		input.prompt.length > 8_000 ||
		typeof firstFrameR2Key !== "string" ||
		!firstFrameR2Key.startsWith(prefix) ||
		(!singleFrame &&
			(typeof input.lastFrameR2Key !== "string" ||
				!input.lastFrameR2Key.startsWith(prefix))) ||
		typeof input.productContext !== "string" ||
		input.productContext.length < 1 ||
		input.productContext.length > 4_000 ||
		!["16:9", "9:16"].includes(String(input.aspectRatio)) ||
		![4, 8].includes(Number(input.durationSeconds))
	)
		return Response.json(
			{ error: "valid organization-owned Veo keyframe request required" },
			{ status: 400 },
		);
	const [first, last] = await Promise.all([
		host.env.VIDEO_BUCKET.get(firstFrameR2Key),
		singleFrame
			? Promise.resolve(null)
			: host.env.VIDEO_BUCKET.get(input.lastFrameR2Key as string),
	]);
	if (!first || (!singleFrame && !last))
		return Response.json({ error: "keyframe not found" }, { status: 404 });
	if (first.size > 7_000_000 || (last?.size ?? 0) > 7_000_000)
		return Response.json(
			{ error: "keyframe exceeds Vertex inline limit" },
			{ status: 413 },
		);
	const firstBytes = await first.arrayBuffer();
	const lastBytes = last ? await last.arrayBuffer() : null;
	try {
		const gateId = first.customMetadata?.gateId;
		if (!gateId) throw new Error("keyframe endpoint has no fidelity gate");
		const receiptObject = await host.env.VIDEO_BUCKET.get(
			`video-keyframes/${organizationId}/${gateId}/receipt.json`,
		);
		if (!receiptObject) throw new Error("keyframe fidelity receipt not found");
		const receiptJson = await receiptObject.text();
		const receiptSha256 = await sha256Hex(receiptJson);
		if (receiptObject.customMetadata?.receiptSha256 !== receiptSha256)
			throw new Error("keyframe fidelity receipt hash mismatch");
		const receipt = JSON.parse(receiptJson) as KeyframeGateReceipt;
		const productContextSha256 = await sha256Hex(input.productContext);
		if (singleFrame) {
			assertApprovedKeyframe(
				organizationId,
				firstFrameR2Key,
				first.customMetadata,
				receipt,
				receiptSha256,
				productContextSha256,
				await sha256Hex(new Uint8Array(firstBytes)),
			);
		} else {
			assertApprovedKeyframePair(
				organizationId,
				firstFrameR2Key,
				input.lastFrameR2Key as string,
				first.customMetadata,
				last?.customMetadata,
				receipt,
				receiptSha256,
				productContextSha256,
				await sha256Hex(new Uint8Array(firstBytes)),
				await sha256Hex(new Uint8Array(lastBytes!)),
			);
		}
	} catch (error) {
		return Response.json(
			{ error: error instanceof Error ? error.message : String(error) },
			{ status: 403 },
		);
	}
	const route = await host.admitGoogle(input.model);
	if (route instanceof Response) return route;
	if (route.payer === "tedix" && !vertexReady(props))
		return vertexUnavailable();
	const upstream = await sendGoogleModel(
		host,
		route,
		{
			model: input.model,
			method: "predictLongRunning",
			body: {
				instances: [
					{
						prompt: input.prompt,
						image: {
							bytesBase64Encoded: bytesToBase64(new Uint8Array(firstBytes)),
							mimeType: first.httpMetadata?.contentType ?? "image/png",
						},
						...(last && lastBytes
							? {
									lastFrame: {
										bytesBase64Encoded: bytesToBase64(
											new Uint8Array(lastBytes),
										),
										mimeType: last.httpMetadata?.contentType ?? "image/png",
									},
								}
							: {}),
					},
				],
				parameters: {
					aspectRatio: input.aspectRatio,
					sampleCount: 1,
					durationSeconds: input.durationSeconds,
				},
			},
			vertexUrl: `${vertexModels(props)}/${encodeURIComponent(input.model)}:predictLongRunning`,
		},
		{
			source: "skill-media-bridge",
			model: input.model,
			usageKind: "other",
			usageUnit: "seconds",
			usageQuantity: Number(input.durationSeconds),
		},
	);
	const body = (await upstream.json().catch(() => null)) as {
		name?: string;
		error?: { message?: string };
	} | null;
	if (!upstream.ok || !body?.name)
		return Response.json(
			{
				error: `Vertex submit failed (${upstream.status}): ${body?.error?.message ?? "no operation name"}`,
			},
			{ status: 502 },
		);
	return Response.json({
		operationName: pinOperation(route, body.name),
		payer: route.payer,
		firstFrameR2Key,
		lastFrameR2Key: singleFrame ? null : input.lastFrameR2Key,
	});
}

export async function judgeVideoRender(
	host: OutboundProviderHost,
	request: Request,
): Promise<Response> {
	const { props } = host;
	const input = (await request.json().catch(() => null)) as {
		r2Key?: unknown;
		model?: unknown;
		productContext?: unknown;
		rubric?: unknown;
		referenceImages?: unknown;
	} | null;
	const organizationId = props.organizationId ?? "";
	const endpoint = props.vertexVideoEndpoint ?? "";
	if (
		!organizationId ||
		!input ||
		typeof input.r2Key !== "string" ||
		!isOrganizationOwnedJudgeVideoKey(input.r2Key, organizationId) ||
		typeof input.productContext !== "string" ||
		input.productContext.length < 1 ||
		input.productContext.length > 8_000
	) {
		return Response.json(
			{ error: "valid organization-owned video judge request required" },
			{ status: 400 },
		);
	}
	const model =
		typeof input.model === "string" &&
		/^[a-zA-Z0-9._-]{1,128}$/.test(input.model)
			? input.model
			: "gemini-2.5-pro";
	let referenceImages;
	try {
		referenceImages = validateReferenceImages(
			Array.isArray(input.referenceImages)
				? (input.referenceImages as never[])
				: undefined,
		);
	} catch (error) {
		return Response.json(
			{ error: error instanceof Error ? error.message : String(error) },
			{ status: 400 },
		);
	}
	const video = await host.env.VIDEO_BUCKET.get(input.r2Key);
	if (!video)
		return Response.json({ error: "video not found" }, { status: 404 });
	if (video.size > MAX_JUDGE_VIDEO_BYTES) {
		return Response.json(
			{ error: `video exceeds ${MAX_JUDGE_VIDEO_BYTES} byte judge limit` },
			{ status: 413 },
		);
	}
	const parts: Array<Record<string, unknown>> = [
		{
			text: videoJudgePrompt({
				productContext: input.productContext,
				rubric:
					typeof input.rubric === "string"
						? input.rubric.slice(0, 8_000)
						: undefined,
			}),
		},
		{ text: "Candidate video:" },
		{
			inlineData: {
				mimeType: "video/mp4",
				data: bytesToBase64(new Uint8Array(await video.arrayBuffer())),
			},
		},
	];
	for (const [index, image] of referenceImages.entries()) {
		parts.push(
			{ text: image.label || `Approved product reference ${index + 1}:` },
			{ inlineData: { mimeType: image.mimeType, data: image.data } },
		);
	}
	const route = await host.admitGoogle(model);
	if (route instanceof Response) return route;
	const vertexUrl = `${endpoint.replace(/\/$/, "")}/${encodeURIComponent(model)}:generateContent`;
	if (route.payer === "tedix" && !regionalVertexReady(props, vertexUrl))
		return Response.json(
			{ error: "configured Vertex endpoint required" },
			{ status: 503 },
		);
	const upstream = await sendGoogleModel(
		host,
		route,
		{
			model,
			method: "generateContent",
			body: {
				contents: [{ role: "user", parts }],
				generationConfig: {
					temperature: 0.1,
					responseMimeType: "application/json",
					responseSchema: videoJudgeResponseSchema,
				},
			},
			vertexUrl,
		},
		{
			source: "skill-media-bridge",
			model,
			extractUsageTokens: true,
		},
	);
	const upstreamBody = await upstream.json().catch(() => null);
	if (!upstream.ok || !upstreamBody) {
		return Response.json(
			{ error: `Vertex video judge failed: ${upstream.status}` },
			{ status: 502 },
		);
	}
	try {
		return Response.json({
			model,
			payer: route.payer,
			video: {
				r2Key: input.r2Key,
				sizeBytes: video.size,
				etag: video.etag,
			},
			referenceImageCount: referenceImages.length,
			usageMetadata:
				(upstreamBody as { usageMetadata?: unknown }).usageMetadata ?? null,
			judgment: extractJudgeJson(upstreamBody),
		});
	} catch (error) {
		return Response.json(
			{ error: error instanceof Error ? error.message : String(error) },
			{ status: 502 },
		);
	}
}

export async function importOrPollVertexVeo(
	host: OutboundProviderHost,
	request: Request,
	url: URL,
): Promise<Response> {
	const { props } = host;
	const input = (await request.json().catch(() => null)) as {
		model?: unknown;
		operationName?: unknown;
	} | null;
	const organizationId = props.organizationId ?? "";
	const operation =
		typeof input?.operationName === "string" &&
		input.operationName.length >= 1 &&
		input.operationName.length <= 1_000
			? readOperation(input.operationName)
			: null;
	if (
		!organizationId ||
		!input ||
		typeof input.model !== "string" ||
		!/^[a-zA-Z0-9._-]{1,128}$/.test(input.model) ||
		!operation
	) {
		return Response.json(
			{ error: "valid Vertex Veo import request required" },
			{ status: 400 },
		);
	}
	if (operation.pin) {
		// Started on an own key: it continues on that key only.
		const route = await host.admitGoogle(input.model, operation.pin);
		if (route instanceof Response) return route;
		if (route.payer !== "tenant")
			return Response.json(
				{ error: "operation key is not available" },
				{ status: 403 },
			);
		return importOrPollGeminiVeo(host, route, {
			model: input.model,
			name: operation.name,
			organizationId,
			poll: url.pathname === "/poll-vertex-veo",
		});
	}
	const endpoint = props.vertexVideoEndpoint ?? "";
	if (!props.googleServiceAccountKey || !endpoint) {
		return Response.json(
			{ error: "valid Vertex Veo import request required" },
			{ status: 400 },
		);
	}
	const operationUrl = new URL(
		`${endpoint.replace(/\/$/, "")}/${encodeURIComponent(input.model)}:fetchPredictOperation`,
	);
	if (!isVertexRegionalHost(operationUrl.hostname)) {
		return Response.json(
			{ error: "configured Vertex endpoint required" },
			{ status: 503 },
		);
	}
	const upstream = await host.callVertex(
		new Request(operationUrl, {
			method: "POST",
			headers: {
				authorization: `Bearer ${await getGoogleAccessToken(props.googleServiceAccountKey)}`,
				"content-type": "application/json",
			},
			body: JSON.stringify({ operationName: operation.name }),
			redirect: "manual",
		}),
		{ source: "skill-media-bridge", model: input.model },
	);
	if (!upstream.ok || !upstream.body) {
		return Response.json(
			{ error: `Vertex media fetch failed: ${upstream.status}` },
			{ status: 502 },
		);
	}
	if (url.pathname === "/poll-vertex-veo") {
		return Response.json({
			done: await vertexOperationDone(upstream.body),
		});
	}
	let videoByteLength: number;
	try {
		videoByteLength = await vertexInlineVideoByteLength(
			upstream.body,
			MAX_VIDEO_ASSET_BYTES,
		);
	} catch (error) {
		return Response.json(
			{
				error:
					"Vertex inline media measurement failed: " +
					(error instanceof Error ? error.message : String(error)),
			},
			{ status: 502 },
		);
	}
	const importUpstream = await host.callVertex(
		new Request(operationUrl, {
			method: "POST",
			headers: {
				authorization:
					"Bearer " +
					(await getGoogleAccessToken(props.googleServiceAccountKey)),
				"content-type": "application/json",
			},
			body: JSON.stringify({ operationName: operation.name }),
			redirect: "manual",
		}),
		{ source: "skill-media-bridge", model: input.model },
	);
	if (!importUpstream.ok || !importUpstream.body) {
		return Response.json(
			{
				error: "Vertex media import fetch failed: " + importUpstream.status,
			},
			{ status: 502 },
		);
	}
	const decoded = vertexInlineVideoStream(
		importUpstream.body,
		MAX_VIDEO_ASSET_BYTES,
	);
	return storeVideoAsset(host, organizationId, {
		readable: decoded.readable,
		completed: decoded.completed,
		byteLength: videoByteLength,
		source: "vertex-inline",
		label: "Vertex inline",
	});
}

/**
 * Poll or import a Veo operation an own Google key started on the Gemini API.
 * The key goes only to the Gemini API: a download that redirects elsewhere
 * is fetched without it.
 */
async function importOrPollGeminiVeo(
	host: OutboundProviderHost,
	route: TenantGoogleRoute,
	input: { model: string; name: string; organizationId: string; poll: boolean },
): Promise<Response> {
	const upstream = await host.callOwnKey(
		route,
		new Request(`${GEMINI_API_ORIGIN}/v1beta/${input.name}`, {
			headers: { "x-goog-api-key": route.apiKey },
			redirect: "manual",
		}),
		{ source: "skill-media-bridge", model: input.model, operationRead: true },
	);
	const body = (await upstream.json().catch(() => null)) as {
		done?: unknown;
	} | null;
	if (!upstream.ok || !body)
		return Response.json(
			{ error: `Gemini API media fetch failed: ${upstream.status}` },
			{ status: 502 },
		);
	if (input.poll) return Response.json({ done: body.done === true });
	const uri = geminiOperationVideoUri(body);
	if (!uri)
		return Response.json(
			{ error: "Gemini API operation has no video" },
			{ status: 502 },
		);
	let media = await fetchHttpOnly(
		new Request(uri, {
			headers: { "x-goog-api-key": route.apiKey },
			redirect: "manual",
		}),
	);
	const location = media.headers.get("location");
	if (
		media.status >= 300 &&
		media.status < 400 &&
		location?.startsWith("https://")
	)
		media = await fetchHttpOnly(new Request(location));
	const byteLength = Number(media.headers.get("content-length"));
	if (!media.ok || !media.body)
		return Response.json(
			{ error: `Gemini API media import fetch failed: ${media.status}` },
			{ status: 502 },
		);
	if (
		!Number.isSafeInteger(byteLength) ||
		byteLength < 1 ||
		byteLength > MAX_VIDEO_ASSET_BYTES
	)
		return Response.json(
			{ error: "Gemini API video has no length within the import limit" },
			{ status: 502 },
		);
	return storeVideoAsset(host, input.organizationId, {
		readable: media.body,
		completed: Promise.resolve(),
		byteLength,
		source: "gemini-api",
		label: "Gemini API",
	});
}

/**
 * Stream a generated video into the organization's R2 folder through a
 * staging key, hashing it on the way, and return its receipt.
 */
async function storeVideoAsset(
	host: OutboundProviderHost,
	organizationId: string,
	video: {
		readable: ReadableStream<Uint8Array>;
		completed: Promise<unknown>;
		byteLength: number;
		source: string;
		label: string;
	},
): Promise<Response> {
	const assetId = crypto.randomUUID();
	const r2Key = videoAssetKey(organizationId, assetId);
	const stagingKey = `${r2Key}.uploading-${crypto.randomUUID()}`;
	const hasher = createSha256.create();
	const hashingStream = new TransformStream<Uint8Array, Uint8Array>({
		transform(chunk, controller) {
			hasher.update(chunk);
			controller.enqueue(chunk);
		},
	});
	const fixed = new FixedLengthStream(video.byteLength);
	const piped = video.readable
		.pipeThrough(hashingStream)
		.pipeTo(fixed.writable);
	// If R2 rejects before it starts consuming the stream, completion may
	// reject after this request has already returned. Observe both branches
	// now; the success path still awaits them below for a full receipt.
	void video.completed.catch(() => undefined);
	void piped.catch(() => undefined);
	let object: R2Object;
	let sha256: string;
	try {
		await host.env.VIDEO_BUCKET.put(stagingKey, fixed.readable, {
			httpMetadata: { contentType: "video/mp4" },
			customMetadata: {
				assetId,
				organizationId,
				source: `${video.source}-staging`,
			},
		});
		await Promise.all([video.completed, piped]);
		const digest = hasher.digest();
		sha256 = Array.from(digest, (byte) =>
			byte.toString(16).padStart(2, "0"),
		).join("");
		const staged = await host.env.VIDEO_BUCKET.get(stagingKey);
		if (!staged?.body)
			throw new Error(
				`staged ${video.label} media disappeared before admission`,
			);
		object = await host.env.VIDEO_BUCKET.put(r2Key, staged.body, {
			httpMetadata: { contentType: "video/mp4" },
			customMetadata: {
				assetId,
				organizationId,
				source: video.source,
				sha256,
			},
			sha256: digest.buffer.slice(
				digest.byteOffset,
				digest.byteOffset + digest.byteLength,
			) as ArrayBuffer,
		});
	} catch (error) {
		return Response.json(
			{
				error: `${video.label} media import failed: ${error instanceof Error ? error.message : String(error)}`,
			},
			{ status: 502 },
		);
	} finally {
		await host.env.VIDEO_BUCKET.delete(stagingKey).catch(() => undefined);
	}
	return Response.json(
		{
			assetId,
			r2Key,
			sizeBytes: object.size,
			mimeType: "video/mp4",
			sha256,
		},
		{ status: 201 },
	);
}

export async function handleGoogleRequest(
	host: OutboundProviderHost,
	request: Request,
	url: URL,
	isVertex: boolean,
): Promise<Response> {
	const { props } = host;
	// A skill that signs its own Google call pays for it: it goes out as
	// sent, with no Tedix or Providers credential and outside the platform
	// Vertex budget and ledger.
	if (
		request.headers.has("authorization") ||
		request.headers.has("x-goog-api-key")
	)
		return fetchHttpOnly(request);
	const call = googleModelCall(
		request.method,
		url.pathname,
		isVertex,
		serviceAccountProjectId(props.googleServiceAccountKey),
	);
	if (!call) {
		// Only model inference may run on a Tedix or Providers credential.
		if (props.googleServiceAccountKey || props.geminiApiKey)
			return Response.json(
				{
					error:
						"Only model inference calls can use the platform Vertex credential",
				},
				{ status: 403 },
			);
		return fetchHttpOnly(request);
	}
	const route = await host.admitGoogle(call.model);
	if (route instanceof Response) return route;
	if (route.payer === "tenant") {
		// The organization's key runs the call on the Gemini API, whichever
		// Google host the skill named; `?key=` never travels with it.
		const target = isVertex
			? new URL(geminiModelUrl(call.model, call.method))
			: new URL(url);
		if (isVertex) target.search = url.search;
		target.searchParams.delete("key");
		const headers = new Headers(request.headers);
		headers.set("x-goog-api-key", route.apiKey);
		return host.callOwnKey(
			route,
			new Request(target.toString(), {
				method: request.method,
				headers,
				body: request.body,
				redirect: "manual",
				// @ts-expect-error duplex required for streaming bodies on Workers
				duplex: request.body ? "half" : undefined,
			}),
			{ source: "skill-network", model: call.model, extractUsageTokens: true },
		);
	}
	if (!isVertex)
		return Response.json(
			{
				error:
					"Tedix runs Google models on Vertex AI. To call the Gemini API, an organization owner can add a Google key on Settings > Providers.",
			},
			{ status: 403 },
		);
	const headers = new Headers(request.headers);
	if (props.googleServiceAccountKey)
		headers.set(
			"authorization",
			`Bearer ${await getGoogleAccessToken(props.googleServiceAccountKey)}`,
		);
	else if (props.geminiApiKey)
		headers.set("x-goog-api-key", props.geminiApiKey);
	else return fetchHttpOnly(request);
	url.searchParams.delete("key");
	// Direct Vertex dispatch is platform-governed (see
	// @tedix/worker-kit/vertex-governance): the platform budget is checked
	// first, then the tenant body is bounded before the platform credential
	// signs it, and the call lands in the per-tedi `tedi_call_costs` ledger.
	await host.assertVertexDailyBudget("skill-network");
	let body: ArrayBuffer | null = null;
	if (request.method !== "GET" && request.method !== "HEAD") {
		const declared = Number(request.headers.get("content-length"));
		if (Number.isSafeInteger(declared)) assertVertexRequestSize(declared);
		body = await request.arrayBuffer();
		assertVertexRequestSize(body.byteLength);
	}
	return host.callVertex(
		new Request(url.toString(), {
			method: request.method,
			headers,
			body,
			redirect: "manual",
		}),
		{
			source: "skill-network",
			model: call.model,
			extractUsageTokens: true,
		},
	);
}
