import { sha256Hex } from "@tedix/worker-kit/crypto";
import {
	assertApprovedKeyframe,
	assertApprovedKeyframePair,
	type KeyframeGateReceipt,
	validateVeoAssetReferenceRequest,
	validateVeoBackgroundRequest,
	veoAssetReferenceRequest,
	veoBackgroundRequest,
} from "./vertex-product-keyframes";
import { bytesToBase64 } from "./outbound-helpers";
import { pinOperation } from "./google-provider-route";
import {
	sendGoogleModel,
	vertexModels,
	vertexReady,
	vertexUnavailable,
	type OutboundProviderHost,
} from "./outbound-provider-google-host";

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
