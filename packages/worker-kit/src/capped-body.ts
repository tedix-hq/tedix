/**
 * Read a request or response body, stopping once it passes `maxBytes`. Returns
 * null for an oversized body: a declared Content-Length is refused before any
 * read, and an undeclared or understated one is cut off mid-stream instead of
 * being buffered whole. An optional signal also cancels a pending body read.
 */
export async function readBytesCapped(
	message: Request | Response,
	maxBytes: number,
	signal?: AbortSignal,
): Promise<Uint8Array<ArrayBuffer> | null> {
	signal?.throwIfAborted();
	const declared = Number(message.headers.get("content-length") ?? "");
	if (Number.isFinite(declared) && declared > maxBytes) return null;
	if (!message.body) return new Uint8Array();
	const reader = message.body.getReader();
	const cancelRead = () => {
		void reader.cancel().catch(() => undefined);
	};
	signal?.addEventListener("abort", cancelRead, { once: true });
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			signal?.throwIfAborted();
			if (done) break;
			total += value.byteLength;
			if (total > maxBytes) {
				cancelRead();
				return null;
			}
			chunks.push(value);
		}
	} finally {
		signal?.removeEventListener("abort", cancelRead);
		reader.releaseLock();
	}
	const bytes = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return bytes;
}

/**
 * Read at most the first `maxBytes` of a response body as text, then cancel the
 * rest. Unlike `readBytesCapped`, an oversized body is cut short, not refused.
 */
export async function readTextPrefix(
	response: Response,
	maxBytes: number,
): Promise<string> {
	if (!response.body) return "";
	const reader = response.body.getReader();
	const decoder = new TextDecoder();
	let remaining = maxBytes;
	let text = "";
	try {
		while (remaining > 0) {
			const { done, value } = await reader.read();
			if (done) break;
			const prefix = value.subarray(0, remaining);
			text += decoder.decode(prefix, { stream: true });
			remaining -= prefix.byteLength;
		}
		return text + decoder.decode();
	} finally {
		void reader.cancel().catch(() => undefined);
		reader.releaseLock();
	}
}

export async function readTextCapped(
	request: Request,
	maxBytes: number,
): Promise<string | null> {
	const bytes = await readBytesCapped(request, maxBytes);
	return bytes && new TextDecoder().decode(bytes);
}
