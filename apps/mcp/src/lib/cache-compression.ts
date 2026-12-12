/** Small payloads can grow under gzip framing. */
export async function compressCacheJson(
	body: string,
): Promise<ArrayBuffer | null> {
	if (body.length < 1_024 || typeof CompressionStream === "undefined")
		return null;
	return new Response(
		new Blob([body]).stream().pipeThrough(new CompressionStream("gzip")),
	).arrayBuffer();
}
