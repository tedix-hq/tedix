import {
	extractJudgeJson,
	isOrganizationOwnedJudgeVideoKey,
	MAX_JUDGE_VIDEO_BYTES,
	validateReferenceImages,
	videoJudgePrompt,
	videoJudgeResponseSchema,
} from "./vertex-video-judge";
import {
	getGoogleAccessToken,
	serviceAccountProjectId,
} from "./outbound-google-auth";
import { bytesToBase64, fetchHttpOnly } from "./outbound-helpers";
import { googleModelCall } from "./vertex-host";
import { geminiModelUrl } from "./google-provider-route";
import { assertVertexRequestSize } from "@tedix/worker-kit/vertex-governance";
import {
	regionalVertexReady,
	sendGoogleModel,
	type OutboundProviderHost,
} from "./outbound-provider-google-host";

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
