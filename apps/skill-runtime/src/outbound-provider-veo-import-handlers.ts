import { sha256 as createSha256 } from "@noble/hashes/sha2.js";
import {
	vertexInlineVideoByteLength,
	vertexInlineVideoStream,
	vertexOperationDone,
} from "./vertex-inline-video";
import { getGoogleAccessToken } from "./outbound-google-auth";
import { videoAssetKey, fetchHttpOnly } from "./outbound-helpers";
import { isVertexRegionalHost } from "./vertex-host";
import {
	GEMINI_API_ORIGIN,
	geminiOperationVideoUri,
	readOperation,
	type TenantGoogleRoute,
} from "./google-provider-route";
import type { OutboundProviderHost } from "./outbound-provider-google-host";

const MAX_VIDEO_ASSET_BYTES = 100_000_000;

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
