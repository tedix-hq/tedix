/**
 * Compress JSON produced by `body` without holding its text. `length` is the
 * JSON length in UTF-16 code units, as `string.length` reports it.
 */
export async function compressCacheJsonStream(
	body: () => ReadableStream<Uint8Array>,
	length: number,
): Promise<ArrayBuffer | null> {
	if (length < 1_024 || typeof CompressionStream === "undefined") return null;
	return new Response(
		body().pipeThrough(new CompressionStream("gzip")),
	).arrayBuffer();
}
