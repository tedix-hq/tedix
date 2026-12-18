import {
	type ImageRenditionRequest,
	isRenditionableRaster,
	parseImageRenditionRequest,
} from "@tedix/api-contract/utils/image-renditions";

/**
 * Authorized picture renditions for private bytes. Every caller runs its own
 * access check (signed URL + authorized file resolution, share-link session,
 * or skill-run media token) before reaching here; this module only changes
 * which bytes leave afterwards. Derivatives live in the same private bucket —
 * never on public hosted delivery — and carry the source etag in their key so
 * a replaced file can never serve a stale rendition.
 */

/** The binding is being enabled separately; until then renditions fall back. */
function getImagesBinding(env: unknown): ImagesBinding | null {
	const binding = (env as { IMAGES?: ImagesBinding }).IMAGES;
	return binding ?? null;
}

const RENDITION_EXTENSIONS: Record<string, string> = {
	"image/webp": "webp",
	"image/avif": "avif",
	"image/jpeg": "jpg",
	"image/png": "png",
};

/** `tenant/.../file` → `tenant/.../file.renditions/640w-<etag>.webp`. */
function renditionDerivativeKey(
	sourceKey: string,
	sourceEtag: string,
	rendition: ImageRenditionRequest,
): string {
	const etag =
		sourceEtag.replace(/[^A-Za-z0-9]/g, "").slice(0, 32) || "noversion";
	return `${sourceKey}.renditions/${rendition.width}w-${etag}.${RENDITION_EXTENSIONS[rendition.format] ?? "img"}`;
}

async function transformRendition(
	images: ImagesBinding,
	source: ReadableStream,
	rendition: ImageRenditionRequest,
): Promise<{ bytes: ArrayBuffer; contentType: string } | null> {
	try {
		const result = await images
			.input(source)
			.transform({ width: rendition.width, fit: "scale-down" })
			.output({ format: rendition.format, quality: 82 });
		const response = result.response();
		return {
			bytes: await response.arrayBuffer(),
			contentType: response.headers.get("Content-Type") ?? rendition.format,
		};
	} catch {
		return null;
	}
}

/**
 * Derivative cache: serve a stored rendition, else transform the source once
 * and keep the bytes. Keyed by source etag, so reuploads mint new keys.
 */
async function getOrCreateRendition(
	bucket: R2Bucket,
	images: ImagesBinding,
	sourceKey: string,
	sourceEtag: string,
	rendition: ImageRenditionRequest,
	loadSource: () => Promise<ReadableStream | null>,
): Promise<{
	body: ArrayBuffer | ReadableStream;
	contentType: string;
	size: number | null;
} | null> {
	const derivativeKey = renditionDerivativeKey(
		sourceKey,
		sourceEtag,
		rendition,
	);
	const cached = await bucket.get(derivativeKey);
	if (cached) {
		return {
			body: cached.body,
			contentType:
				cached.httpMetadata?.contentType ??
				cached.customMetadata?.contentType ??
				rendition.format,
			size: cached.size,
		};
	}
	const source = await loadSource();
	if (!source) return null;
	const transformed = await transformRendition(images, source, rendition);
	if (!transformed) return null;
	await bucket.put(derivativeKey, transformed.bytes, {
		httpMetadata: { contentType: transformed.contentType },
		customMetadata: {
			contentType: transformed.contentType,
			sourceKey,
			sourceEtag,
		},
	});
	return {
		body: transformed.bytes,
		contentType: transformed.contentType,
		size: transformed.bytes.byteLength,
	};
}

const PRIVATE_HEADERS = {
	"Cache-Control": "private, no-store",
	"X-Content-Type-Options": "nosniff",
};

/**
 * Stream a rendition of a workspace file already authorized by the caller.
 * Returns null when no rendition applies (no `w` param, non-raster type, no
 * binding or a failed transform) so the caller serves the original.
 */
export async function serveWorkspaceFileRendition(
	request: Request,
	env: unknown,
	bucket: R2Bucket,
	file: { key: string; mimeType: string },
): Promise<Response | null> {
	if (request.method !== "GET") return null;
	const rendition = parseImageRenditionRequest(request.url);
	if (!rendition || !isRenditionableRaster(file.mimeType)) return null;
	const images = getImagesBinding(env);
	if (!images) return null;
	const source = await bucket.head(file.key);
	if (!source) return null;
	const served = await getOrCreateRendition(
		bucket,
		images,
		file.key,
		source.etag,
		rendition,
		async () => {
			const object = await bucket.get(file.key, {
				onlyIf: { etagMatches: source.etag },
			});
			return object && "body" in object ? object.body : null;
		},
	);
	if (!served) return null;
	return new Response(served.body, {
		status: 200,
		headers: {
			...PRIVATE_HEADERS,
			"Content-Type": served.contentType,
			...(served.size == null ? {} : { "Content-Length": String(served.size) }),
		},
	});
}

/**
 * Rendition of in-memory media bytes (skill-run artifacts), cached under the
 * artifact's R2 key when it has one. Returns null when no rendition applies.
 */
export async function renderMediaRendition(
	request: Request,
	env: unknown,
	bucket: R2Bucket | undefined,
	sourceKey: string | null,
	bytes: ArrayBuffer | Uint8Array,
	mimeType: string,
): Promise<{ bytes: ArrayBuffer; mimeType: string } | null> {
	if (request.method !== "GET") return null;
	const rendition = parseImageRenditionRequest(request.url);
	if (!rendition || !isRenditionableRaster(mimeType)) return null;
	const images = getImagesBinding(env);
	if (!images) return null;
	const served =
		bucket && sourceKey
			? await getOrCreateRendition(
					bucket,
					images,
					sourceKey,
					(await bucket.head(sourceKey))?.etag ?? "noversion",
					rendition,
					async () => new Response(bytes).body,
				)
			: await transformRendition(
					images,
					new Response(bytes).body!,
					rendition,
				).then((t) =>
					t
						? {
								body: t.bytes,
								contentType: t.contentType,
								size: t.bytes.byteLength,
							}
						: null,
				);
	if (!served) return null;
	return {
		bytes:
			served.body instanceof ArrayBuffer
				? served.body
				: await new Response(served.body).arrayBuffer(),
		mimeType: served.contentType,
	};
}
