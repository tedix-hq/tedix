export interface MediaHttpMetadata {
	contentType?: string;
	cacheControl?: string;
	contentDisposition?: string;
	contentEncoding?: string;
	contentLanguage?: string;
}

const HTTP_METADATA_FIELDS = [
	"contentType",
	"cacheControl",
	"contentDisposition",
	"contentEncoding",
	"contentLanguage",
] as const;

export function readHttpMetadata(headers: Headers): MediaHttpMetadata {
	return {
		contentType: headers.get("content-type") ?? undefined,
		cacheControl: headers.get("cache-control") ?? undefined,
		contentDisposition: headers.get("content-disposition") ?? undefined,
		contentEncoding: headers.get("content-encoding") ?? undefined,
		contentLanguage: headers.get("content-language") ?? undefined,
	};
}

export function assertHttpMetadataMatches(
	actual: MediaHttpMetadata | undefined,
	expected: MediaHttpMetadata,
	message: string,
): void {
	if (
		HTTP_METADATA_FIELDS.some(
			(field) =>
				(actual?.[field] ?? undefined) !== (expected[field] ?? undefined),
		)
	)
		throw new Error(message);
}

export function mediaHttpHeaders(
	metadata: MediaHttpMetadata,
): Record<string, string> {
	const headers: Record<string, string> = {};
	for (const [name, value] of [
		["Content-Type", metadata.contentType],
		["Cache-Control", metadata.cacheControl],
		["Content-Disposition", metadata.contentDisposition],
		["Content-Encoding", metadata.contentEncoding],
		["Content-Language", metadata.contentLanguage],
	] as const)
		if (value) headers[name] = value;
	return headers;
}

export function sourceUrl(
	accountId: string,
	slug: string,
	key?: string,
): string {
	const root = `https://api.cloudflare.com/client/v4/accounts/${accountId}/r2/buckets/tedix-cms-media-${slug}/objects`;
	return key === undefined ? root : `${root}/${encodeURIComponent(key)}`;
}
