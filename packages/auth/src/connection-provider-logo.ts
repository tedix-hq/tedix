import { guardedFetch } from "@tedix/ssrf-guard";

const MAX_DESCOPE_LOGO_BYTES = 256 * 1024;
const DESCOPE_LOGO_CONTENT_TYPES = new Set([
	"image/gif",
	"image/jpeg",
	"image/png",
	"image/svg+xml",
	"image/webp",
	"image/x-icon",
	"image/vnd.microsoft.icon",
]);

function isDataImageLogo(value: string): boolean {
	return /^data:image\/[a-z0-9.+-]+;base64,/i.test(value.trim());
}

export function isHttpLogoUrl(value: string): boolean {
	try {
		const protocol = new URL(value).protocol;
		return protocol === "https:" || protocol === "http:";
	} catch {
		return false;
	}
}

function logoContentTypeFromUrl(url: string): string | null {
	const pathname = (() => {
		try {
			return new URL(url).pathname.toLowerCase();
		} catch {
			return "";
		}
	})();
	if (pathname.endsWith(".svg")) return "image/svg+xml";
	if (pathname.endsWith(".png")) return "image/png";
	if (pathname.endsWith(".jpg") || pathname.endsWith(".jpeg"))
		return "image/jpeg";
	if (pathname.endsWith(".webp")) return "image/webp";
	if (pathname.endsWith(".gif")) return "image/gif";
	if (pathname.endsWith(".ico")) return "image/x-icon";
	return null;
}

function normalizeLogoContentType(
	contentType: string | null,
	url: string,
): string | null {
	const normalized = contentType?.split(";")[0]?.trim().toLowerCase();
	if (normalized && DESCOPE_LOGO_CONTENT_TYPES.has(normalized)) {
		return normalized;
	}
	return logoContentTypeFromUrl(url);
}

function bytesToBase64(bytes: Uint8Array): string {
	let binary = "";
	const chunkSize = 0x8000;
	for (let offset = 0; offset < bytes.length; offset += chunkSize) {
		binary += String.fromCharCode(
			...bytes.subarray(offset, offset + chunkSize),
		);
	}
	return btoa(binary);
}

async function fetchLogoDataUri(logoUrl: string): Promise<string | null> {
	try {
		const response = await guardedFetch(logoUrl, {
			signal: AbortSignal.timeout(5000),
			headers: {
				Accept: "image/avif,image/webp,image/svg+xml,image/*,*/*;q=0.8",
				"User-Agent": "Tedix Descope Logo Sync/1.0 (+https://tedix.dev)",
			},
		});
		const reader = response.body?.getReader();
		if (!reader) return null;
		try {
			if (!response.ok) return null;
			const contentType = normalizeLogoContentType(
				response.headers.get("content-type"),
				logoUrl,
			);
			if (!contentType) return null;
			const contentLength = Number(response.headers.get("content-length"));
			if (
				Number.isFinite(contentLength) &&
				contentLength > MAX_DESCOPE_LOGO_BYTES
			)
				return null;

			let buffer: Uint8Array | undefined;
			let size = 0;
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				if (size + value.byteLength > MAX_DESCOPE_LOGO_BYTES) return null;
				if (value.byteLength === 0) continue;
				if (!buffer) {
					const declared = Number.isSafeInteger(contentLength)
						? contentLength
						: 0;
					buffer = new Uint8Array(Math.max(declared, value.byteLength));
				} else if (size + value.byteLength > buffer.length) {
					const capacity = Math.max(size + value.byteLength, buffer.length * 2);
					const grown = new Uint8Array(
						Math.min(capacity, MAX_DESCOPE_LOGO_BYTES),
					);
					grown.set(buffer);
					buffer = grown;
				}
				buffer.set(value, size);
				size += value.byteLength;
			}
			if (!buffer) return null;
			return `data:${contentType};base64,${bytesToBase64(buffer.subarray(0, size))}`;
		} finally {
			void reader.cancel().catch(() => {});
			reader.releaseLock();
		}
	} catch {
		return null;
	}
}

export async function normalizeDescopeLogoValue(
	logo: string | undefined,
): Promise<string | undefined> {
	if (!logo) return logo;
	const trimmed = logo.trim();
	if (!trimmed) return undefined;
	if (isDataImageLogo(trimmed)) return trimmed;
	if (!isHttpLogoUrl(trimmed)) return trimmed;
	return (await fetchLogoDataUri(trimmed)) ?? trimmed;
}
