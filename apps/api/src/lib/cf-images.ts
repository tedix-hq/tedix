/**
 * Cloudflare Images (Hosted Images) helpers.
 *
 * Entity images (org/app/tedi logos + avatars) are stored in Cloudflare Images
 * via Direct Creator Upload: the browser uploads straight to the one-time
 * `uploadURL` minted here, avoiding Worker request-body limits. We persist only
 * the `public` delivery URL on the entity row. Small marks in Tedix OS ask for
 * the account's fixed `avatar` variant instead; flexible variants are off.
 *
 * Auth: `CF_IMAGES_TOKEN` is an account-scoped API token with
 * `Account → Cloudflare Images → Edit`. `CF_ACCOUNT_HASH` is the public-safe
 * delivery hash that appears in every imagedelivery.net URL.
 */

import { CloudflareImageIdSchema } from "@tedix/api-contract/schemas/cloudflare-image-id";
import { createError, createUnavailableError, ErrorCodes } from "../rpc/orpc";

const IMAGES_API_BASE = "https://api.cloudflare.com/client/v4";

/** Metadata calls; uploads and imports move more data and get longer. */
const API_TIMEOUT_MS = 15_000;
const TRANSFER_TIMEOUT_MS = 30_000;

interface CfImagesEnv {
	CF_ACCOUNT_ID: string;
	CF_IMAGES_TOKEN: string;
	CF_ACCOUNT_HASH: string;
}

/** Default delivery variant, stored on entity rows. */
const DEFAULT_VARIANT = "public";

interface CfApiResponse<T> {
	success: boolean;
	result: T;
	errors: Array<{ code: number; message: string }>;
}

function authHeaders(env: CfImagesEnv): HeadersInit {
	return { Authorization: `Bearer ${env.CF_IMAGES_TOKEN}` };
}

/**
 * Run one Images API call under a deadline that covers the response body too.
 * A stalled Images API surfaces as SERVICE_UNAVAILABLE instead of hanging the
 * request until the Worker limit.
 */
async function withDeadline<T>(
	action: string,
	timeoutMs: number,
	run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
	try {
		return await run(AbortSignal.timeout(timeoutMs));
	} catch (error) {
		if (error instanceof DOMException && error.name === "TimeoutError") {
			throw createUnavailableError(
				"cf_images_timeout",
				`Cloudflare Images ${action} timed out`,
			);
		}
		throw error;
	}
}

async function readCfJson<T>(res: Response, action: string): Promise<T> {
	// Read the text first so a body-read timeout still reaches withDeadline;
	// only a non-JSON body (an HTML 502 page, an empty reply) is tolerated.
	const text = await res.text();
	let parsed: unknown = null;
	try {
		parsed = JSON.parse(text);
	} catch {}
	const body =
		parsed && typeof parsed === "object"
			? (parsed as Partial<CfApiResponse<T>>)
			: null;
	if (!res.ok || !body?.success) {
		const detail = Array.isArray(body?.errors)
			? body.errors.map((e) => `${e.code}: ${e.message}`).join("; ")
			: "";
		throw new Error(
			`Cloudflare Images ${action} failed: ${detail || res.status}`,
		);
	}
	return body.result as T;
}

/**
 * Mint a one-time Direct Creator Upload URL. The browser POSTs the file to the
 * returned `uploadURL`; the resulting image's id equals the returned `id`.
 */
export async function requestDirectUpload(
	env: CfImagesEnv,
	opts: {
		/** Stored on the CF image; used to trace ownership and for cleanup. */
		metadata?: Record<string, string>;
		/** Public delivery by default (entity logos are public). */
		requireSignedURLs?: boolean;
	} = {},
): Promise<{ id: string; uploadURL: string }> {
	const form = new FormData();
	form.set("requireSignedURLs", String(opts.requireSignedURLs ?? false));
	if (opts.metadata) {
		form.set("metadata", JSON.stringify(opts.metadata));
	}

	return withDeadline("direct_upload", API_TIMEOUT_MS, async (signal) => {
		const res = await fetch(
			`${IMAGES_API_BASE}/accounts/${env.CF_ACCOUNT_ID}/images/v2/direct_upload`,
			{ method: "POST", headers: authHeaders(env), body: form, signal },
		);
		return readCfJson<{ id: string; uploadURL: string }>(res, "direct_upload");
	});
}

/**
 * Server-side upload of raw image bytes to Cloudflare Images (POST images/v1).
 * Used by the programmatic/MCP path; the browser uses Direct Creator Upload.
 */
export async function uploadImageBytes(
	env: CfImagesEnv,
	file: ArrayBuffer,
	opts: {
		filename: string;
		contentType: string;
		metadata?: Record<string, string>;
		requireSignedURLs?: boolean;
	},
): Promise<{ id: string }> {
	const form = new FormData();
	form.append(
		"file",
		new Blob([file], { type: opts.contentType }),
		opts.filename,
	);
	form.set("requireSignedURLs", String(opts.requireSignedURLs ?? false));
	if (opts.metadata) {
		form.set("metadata", JSON.stringify(opts.metadata));
	}

	return withDeadline("upload", TRANSFER_TIMEOUT_MS, async (signal) => {
		const res = await fetch(
			`${IMAGES_API_BASE}/accounts/${env.CF_ACCOUNT_ID}/images/v1`,
			{ method: "POST", headers: authHeaders(env), body: form, signal },
		);
		return readCfJson<{ id: string }>(res, "upload");
	});
}

/**
 * Import an image into Cloudflare Images directly from a public URL
 * (POST images/v1 with a `url` field). Used by the R2 → CF Images backfill;
 * Cloudflare fetches the source, so the Worker never streams the bytes.
 */
export async function importImageFromUrl(
	env: CfImagesEnv,
	url: string,
	opts: { metadata?: Record<string, string>; requireSignedURLs?: boolean } = {},
): Promise<{ id: string }> {
	const form = new FormData();
	form.set("url", url);
	form.set("requireSignedURLs", String(opts.requireSignedURLs ?? false));
	if (opts.metadata) {
		form.set("metadata", JSON.stringify(opts.metadata));
	}

	return withDeadline(
		"import from url",
		TRANSFER_TIMEOUT_MS,
		async (signal) => {
			const res = await fetch(
				`${IMAGES_API_BASE}/accounts/${env.CF_ACCOUNT_ID}/images/v1`,
				{ method: "POST", headers: authHeaders(env), body: form, signal },
			);
			return readCfJson<{ id: string }>(res, "import from url");
		},
	);
}

function imageApiUrl(env: CfImagesEnv, imageId: string): string {
	const id = CloudflareImageIdSchema.safeParse(imageId);
	if (!id.success) {
		throw createError(ErrorCodes.BAD_REQUEST, "Invalid Cloudflare image ID");
	}
	return `${IMAGES_API_BASE}/accounts/${env.CF_ACCOUNT_ID}/images/v1/${id.data}`;
}

/** Fetch image details — used to confirm a Direct Creator Upload actually landed. */
export async function getCfImage(
	env: CfImagesEnv,
	imageId: string,
): Promise<{
	id: string;
	uploaded: string;
	meta?: Record<string, string>;
} | null> {
	const url = imageApiUrl(env, imageId);
	return withDeadline("get image", API_TIMEOUT_MS, async (signal) => {
		const res = await fetch(url, {
			method: "GET",
			headers: authHeaders(env),
			signal,
		});
		if (res.status === 404) return null;
		return readCfJson<{
			id: string;
			uploaded: string;
			meta?: Record<string, string>;
		}>(res, "get image");
	});
}

/** Delete an image and purge all its variants from cache. Idempotent on 404. */
export async function deleteCfImage(
	env: CfImagesEnv,
	imageId: string,
): Promise<void> {
	const url = imageApiUrl(env, imageId);
	await withDeadline("delete image", API_TIMEOUT_MS, async (signal) => {
		const res = await fetch(url, {
			method: "DELETE",
			headers: authHeaders(env),
			signal,
		});
		if (res.status === 404) return;
		await readCfJson<unknown>(res, "delete image");
	});
}

/** Build a public delivery URL: imagedelivery.net/<hash>/<id>/<variant>. */
export function buildDeliveryUrl(
	accountHash: string,
	imageId: string,
	variant: string = DEFAULT_VARIANT,
): string {
	return `https://imagedelivery.net/${accountHash}/${imageId}/${variant}`;
}

/**
 * Extract the image id only from canonical HTTPS delivery URLs. Legacy and
 * foreign URLs return null. This validates URL shape, not account ownership.
 */
export function extractImageId(url: string | null | undefined): string | null {
	if (!url) return null;
	// URL parsing tolerates missing slashes, backslashes and stripped whitespace.
	if (!/^https:\/\//i.test(url) || /[\s\\]/.test(url)) return null;
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return null;
	}
	if (
		parsed.origin !== "https://imagedelivery.net" ||
		parsed.username ||
		parsed.password
	) {
		return null;
	}
	const match = parsed.pathname.match(/^\/[^/]+\/([0-9a-fA-F-]{16,})\/[^/]+$/);
	return match?.[1] ?? null;
}
